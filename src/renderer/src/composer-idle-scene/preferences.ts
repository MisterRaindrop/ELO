import { useSyncExternalStore } from "react";
import { DEFAULT_IDLE_SCENE_THEME_ID, resolveIdleSceneTheme } from "./registry";
import type { IdleScenePreferences } from "./types";

export const COMPOSER_IDLE_SCENE_STORAGE_KEY = "moshi-hub.composer-idle-scene";
export const DEFAULT_COMPOSER_IDLE_DELAY_MS = 5_000;
export const MIN_COMPOSER_IDLE_DELAY_MS = 2_000;
export const MAX_COMPOSER_IDLE_DELAY_MS = 300_000;
export const COMPOSER_IDLE_DELAY_CHOICES_MS = [5_000, 15_000, 30_000] as const;

const PREFERENCES_SCHEMA_VERSION = 3;

export const defaultIdleScenePreferences: IdleScenePreferences = {
  enabled: true,
  themeId: DEFAULT_IDLE_SCENE_THEME_ID,
  idleDelayMs: DEFAULT_COMPOSER_IDLE_DELAY_MS,
};

type SettingsStorage = Pick<Storage, "getItem" | "setItem">;

interface StoredIdleScenePreferences extends Partial<IdleScenePreferences> {
  v?: number;
}

function browserStorage(): SettingsStorage | undefined {
  try {
    return globalThis.window?.localStorage;
  } catch {
    return undefined;
  }
}

function clampIdleDelay(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return defaultIdleScenePreferences.idleDelayMs;
  }
  return Math.min(MAX_COMPOSER_IDLE_DELAY_MS, Math.max(MIN_COMPOSER_IDLE_DELAY_MS, Math.round(value)));
}

function normalizePreferences(value: unknown): IdleScenePreferences {
  const input = value && typeof value === "object" ? (value as StoredIdleScenePreferences) : {};
  const version = typeof input.v === "number" ? input.v : 1;
  const themeId = version < 3 && input.themeId === "snowball-fight" ? DEFAULT_IDLE_SCENE_THEME_ID : input.themeId;
  const theme = resolveIdleSceneTheme(typeof themeId === "string" ? themeId : undefined);
  // Upgrade legacy v1 records that persisted the old 25s default to the 5s default.
  const migratedDelay =
    version < 2 && input.idleDelayMs === 25_000 ? DEFAULT_COMPOSER_IDLE_DELAY_MS : input.idleDelayMs;
  return {
    enabled: input.enabled !== false,
    themeId: theme.id,
    idleDelayMs: clampIdleDelay(migratedDelay),
  };
}

export function readIdleScenePreferences(
  storage: SettingsStorage | undefined = browserStorage(),
): IdleScenePreferences {
  if (!storage) return defaultIdleScenePreferences;
  try {
    const raw = storage.getItem(COMPOSER_IDLE_SCENE_STORAGE_KEY);
    if (!raw) return defaultIdleScenePreferences;
    return normalizePreferences(JSON.parse(raw));
  } catch {
    return defaultIdleScenePreferences;
  }
}

const listeners = new Set<() => void>();
let cachedRaw: string | null | undefined;
let cachedPreferences: IdleScenePreferences = defaultIdleScenePreferences;

function snapshot(): IdleScenePreferences {
  const storage = browserStorage();
  if (!storage) return defaultIdleScenePreferences;
  let raw: string | null = null;
  try {
    raw = storage.getItem(COMPOSER_IDLE_SCENE_STORAGE_KEY);
  } catch {
    return defaultIdleScenePreferences;
  }
  if (raw === cachedRaw) return cachedPreferences;
  cachedRaw = raw;
  cachedPreferences = raw
    ? (() => {
        try {
          return normalizePreferences(JSON.parse(raw));
        } catch {
          return defaultIdleScenePreferences;
        }
      })()
    : defaultIdleScenePreferences;
  return cachedPreferences;
}

function emitChange(): void {
  cachedRaw = undefined;
  for (const listener of listeners) listener();
}

export function setIdleScenePreferences(
  next: Partial<IdleScenePreferences> | IdleScenePreferences,
  storage: SettingsStorage | undefined = browserStorage(),
): IdleScenePreferences {
  const current = readIdleScenePreferences(storage);
  const normalized = normalizePreferences({ ...current, ...next, v: PREFERENCES_SCHEMA_VERSION });
  if (storage) {
    try {
      storage.setItem(
        COMPOSER_IDLE_SCENE_STORAGE_KEY,
        JSON.stringify({ ...normalized, v: PREFERENCES_SCHEMA_VERSION }),
      );
    } catch {
      // Ignore storage quota / privacy mode failures cleanly.
    }
  }
  if (!storage || storage === browserStorage()) {
    emitChange();
  }
  return normalized;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent): void => {
    if (event.key === null || event.key === COMPOSER_IDLE_SCENE_STORAGE_KEY) {
      emitChange();
    }
  };
  globalThis.window?.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    globalThis.window?.removeEventListener("storage", onStorage);
  };
}

export function useIdleScenePreferences(): IdleScenePreferences {
  return useSyncExternalStore(subscribe, snapshot, () => defaultIdleScenePreferences);
}
