// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BrowserCookieSettings } from "../../../shared/browser-cookies/types";
import type { BrowserCookieSettingsStoreApi } from "../contracts";

interface StoreOptions {
  dataDirectory: string;
  checkSecureStorage: () => { available: boolean; reason?: string };
  onKeepSessionCookiesChanged?: (enabled: boolean) => Promise<{ ok: boolean; error?: string }>;
}

interface StoredSettings {
  browserSuggestSignInImport: boolean;
  browserKeepSessionCookies: boolean;
  declinedByPartition: Record<string, string[]>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The runtime needs the restore preference synchronously, before the first navigation.
function readSettings(path: string): StoredSettings {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const raw = isRecord(data) ? data : {};
  const declinedByPartition: Record<string, string[]> = Object.create(null);
  if (isRecord(raw.declinedByPartition)) {
    for (const [partition, sites] of Object.entries(raw.declinedByPartition)) {
      if (!partition || !Array.isArray(sites)) continue;
      const valid = sites.filter((site): site is string => typeof site === "string" && !!site.trim());
      if (valid.length) declinedByPartition[partition] = [...new Set(valid)];
    }
  }
  return {
    browserSuggestSignInImport: raw.browserSuggestSignInImport !== false,
    browserKeepSessionCookies: raw.browserKeepSessionCookies !== false,
    declinedByPartition,
  };
}

async function writeSettings(path: string, settings: StoredSettings): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, JSON.stringify(settings), { mode: 0o600, flag: "wx", flush: true });
    await rename(temporaryPath, path);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

export function createBrowserCookieSettingsStore(options: StoreOptions): BrowserCookieSettingsStoreApi {
  const path = join(options.dataDirectory, "browser-cookies", "settings.json");
  let stored = readSettings(path);
  // On failed deletion the next launch must stay opted out, even if another preference changes.
  let confirmedKeep = stored.browserKeepSessionCookies;
  const listeners = new Set<(settings: BrowserCookieSettings) => void>();
  let pending: Promise<unknown> = Promise.resolve();

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation);
    pending = result.catch(() => undefined);
    return result;
  }

  function declinedCount(): number {
    return Object.values(stored.declinedByPartition).reduce((count, sites) => count + sites.length, 0);
  }

  function getSettings(): BrowserCookieSettings {
    const { available, reason } = options.checkSecureStorage();
    return {
      browserSuggestSignInImport: stored.browserSuggestSignInImport,
      browserKeepSessionCookies: confirmedKeep,
      secureStorageAvailable: available,
      ...(!available && reason !== undefined ? { secureStorageReason: reason } : {}),
      declinedSiteCount: declinedCount(),
    };
  }

  function notify(): BrowserCookieSettings {
    const settings = getSettings();
    for (const listener of listeners) listener({ ...settings });
    return settings;
  }

  async function setKeep(enabled: boolean): Promise<void> {
    if (!options.onKeepSessionCookiesChanged) return;
    const result = await options.onKeepSessionCookiesChanged(enabled);
    if (result.ok !== true) throw new Error(result.error || "Could not change session cookie persistence.");
  }

  async function save(next: StoredSettings): Promise<void> {
    await writeSettings(path, next);
    stored = next;
  }

  async function saveDeclines(declinedByPartition: Record<string, string[]>): Promise<void> {
    await save({ ...stored, declinedByPartition });
    notify();
  }

  function declinedSites(partition: string): string[] {
    return Object.hasOwn(stored.declinedByPartition, partition) ? stored.declinedByPartition[partition] : [];
  }

  return {
    getSettings,
    updateSettings({ browserSuggestSignInImport: suggest, browserKeepSessionCookies: keep }) {
      return enqueue(async () => {
        const next = { ...stored };
        if (typeof suggest === "boolean") next.browserSuggestSignInImport = suggest;
        if (typeof keep === "boolean") next.browserKeepSessionCookies = keep;
        const suggestChanged = next.browserSuggestSignInImport !== stored.browserSuggestSignInImport;
        if (keep === false) {
          // Start cleanup first, persist the intent while it runs, and allow explicit retries.
          const [cleanup, write] = await Promise.allSettled([
            setKeep(false),
            save(next).then(() => {
              // A combined patch must withdraw banners without waiting for snapshot removal.
              if (suggestChanged) notify();
            }),
          ]);
          if (write.status === "rejected") throw write.reason;
          if (cleanup.status === "rejected") throw cleanup.reason;
          if (!confirmedKeep) return getSettings();
          confirmedKeep = false;
        } else {
          const enabling = keep === true && !stored.browserKeepSessionCookies;
          if (!suggestChanged && !enabling) return getSettings();
          if (enabling) await setKeep(true);
          await save(next);
          if (enabling) confirmedKeep = true;
        }
        return notify();
      });
    },
    isSiteDeclined(partition, site) {
      return declinedSites(partition).includes(site);
    },
    declineSitePermanently(partition, site) {
      return enqueue(async () => {
        const sites = declinedSites(partition);
        if (sites.includes(site)) return;
        await saveDeclines({ ...stored.declinedByPartition, [partition]: [...sites, site] });
      });
    },
    clearDeclinedSites() {
      return enqueue(async () => {
        const cleared = declinedCount();
        if (cleared) await saveDeclines({});
        return { cleared };
      });
    },
    clearPartitionDeclinedSites(partition) {
      return enqueue(async () => {
        if (!declinedSites(partition).length) return;
        const remaining = { ...stored.declinedByPartition };
        delete remaining[partition];
        await saveDeclines(remaining);
      });
    },
    onSettingsChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
