import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrowserCookieSettingsStore } from "./index";

let dataDirectory: string;
let directory: string;
let file: string;

beforeEach(() => {
  dataDirectory = mkdtempSync(join(tmpdir(), "browser-cookie-settings-"));
  directory = join(dataDirectory, "browser-cookies");
  file = join(directory, "settings.json");
});
afterEach(() => rmSync(dataDirectory, { force: true, recursive: true }));

function openStore(options: Partial<Parameters<typeof createBrowserCookieSettingsStore>[0]> = {}) {
  return createBrowserCookieSettingsStore({
    dataDirectory,
    checkSecureStorage: () => ({ available: true }),
    ...options,
  });
}

describe("browser cookie settings", () => {
  it("exposes defaults and live secure storage availability without persisting backend details", async () => {
    const checkSecureStorage = vi.fn(() => ({ available: false, reason: "Weak backend" }));
    const store = openStore({ checkSecureStorage });
    expect(store.getSettings()).toEqual({
      browserSuggestSignInImport: true,
      browserKeepSessionCookies: true,
      secureStorageAvailable: false,
      secureStorageReason: "Weak backend",
      declinedSiteCount: 0,
    });
    checkSecureStorage.mockReturnValue({ available: true, reason: "" });
    expect(store.getSettings().secureStorageAvailable).toBe(true);
    expect(store.getSettings()).not.toHaveProperty("secureStorageReason");
    await store.updateSettings({ browserSuggestSignInImport: false });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      browserSuggestSignInImport: false,
      browserKeepSessionCookies: true,
      declinedByPartition: {},
    });
    expect(openStore().getSettings().browserSuggestSignInImport).toBe(false);
  });

  it.each(["{broken", "null", "[]", '{"browserKeepSessionCookies":0,"browserSuggestSignInImport":"false"}'])(
    "recovers from damaged settings %s and replaces the file privately",
    async (raw) => {
      mkdirSync(directory);
      writeFileSync(file, raw, { mode: 0o644 });
      const store = openStore();
      expect(store.getSettings()).toMatchObject({
        browserKeepSessionCookies: true,
        browserSuggestSignInImport: true,
        declinedSiteCount: 0,
      });
      await store.declineSitePermanently("a", "example.com");
      expect(readdirSync(directory)).toEqual(["settings.json"]);
      if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(openStore().isSiteDeclined("a", "example.com")).toBe(true);
    },
  );

  it("isolates malformed entries and inherited keys", async () => {
    mkdirSync(directory);
    writeFileSync(
      file,
      '{"browserKeepSessionCookies":false,"declinedByPartition":{"a":[false,"",null,"x.io","x.io"],"b":3}}',
    );
    const store = openStore();
    expect(store.getSettings()).toMatchObject({ declinedSiteCount: 1, browserKeepSessionCookies: false });
    expect(store.isSiteDeclined("constructor", "x.io")).toBe(false);
    await store.declineSitePermanently("__proto__", "example.com");
    expect(openStore().isSiteDeclined("__proto__", "example.com")).toBe(true);
    expect(store.isSiteDeclined("a", "example.com")).toBe(false);
  });

  it("serializes concurrent mutations, deduplicates per partition and reports the exact number cleared", async () => {
    const store = openStore();
    const listener = vi.fn();
    const unsubscribe = store.onSettingsChanged(listener);
    await Promise.all([
      store.declineSitePermanently("a", "example.com"),
      store.updateSettings({ browserSuggestSignInImport: false }),
      store.declineSitePermanently("b", "example.com"),
      store.declineSitePermanently("a", "gitlab.com"),
      store.declineSitePermanently("a", "example.com"),
    ]);
    expect(listener).toHaveBeenCalledTimes(4);
    unsubscribe();
    expect(openStore().getSettings()).toMatchObject({ declinedSiteCount: 3, browserSuggestSignInImport: false });
    await store.clearPartitionDeclinedSites("b");
    expect(openStore().isSiteDeclined("b", "example.com")).toBe(false);
    expect(openStore().isSiteDeclined("a", "example.com")).toBe(true);
    expect(await store.clearDeclinedSites()).toEqual({ cleared: 2 });
    expect(await store.clearDeclinedSites()).toEqual({ cleared: 0 });
    expect(openStore().getSettings().declinedSiteCount).toBe(0);
    expect(listener).toHaveBeenCalledTimes(4);
  });

  it("persists a pending opt-out but waits for cleanup before confirming it", async () => {
    let finish!: (result: { ok: boolean }) => void;
    const cleanup = new Promise<{ ok: boolean }>((resolve) => {
      finish = resolve;
    });
    const changed = vi.fn(() => cleanup);
    const store = openStore({ onKeepSessionCookiesChanged: changed });
    const listener = vi.fn();
    store.onSettingsChanged(listener);
    const pending = store.updateSettings({ browserKeepSessionCookies: false });
    await vi.waitFor(() => expect(openStore().getSettings().browserKeepSessionCookies).toBe(false));
    expect(changed).toHaveBeenCalledWith(false);
    expect(store.getSettings().browserKeepSessionCookies).toBe(true);
    expect(listener).not.toHaveBeenCalled();
    finish({ ok: true });
    expect((await pending).browserKeepSessionCookies).toBe(false);
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ browserKeepSessionCookies: false }));
    await store.updateSettings({ browserKeepSessionCookies: true });
    expect(changed).toHaveBeenLastCalledWith(true);
    expect(openStore().getSettings().browserKeepSessionCookies).toBe(true);
  });

  it("notifies suggestion opt-out even while snapshot deletion is pending", async () => {
    let finish!: (result: { ok: boolean; error: string }) => void;
    const cleanup = new Promise<{ ok: boolean; error: string }>((resolve) => {
      finish = resolve;
    });
    const store = openStore({ onKeepSessionCookiesChanged: () => cleanup });
    const listener = vi.fn();
    store.onSettingsChanged(listener);
    const pending = store.updateSettings({ browserKeepSessionCookies: false, browserSuggestSignInImport: false });
    await vi.waitFor(() =>
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({
          browserSuggestSignInImport: false,
          browserKeepSessionCookies: true,
        }),
      ),
    );
    finish({ ok: false, error: "snapshot remains" });
    await expect(pending).rejects.toThrow("snapshot remains");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(openStore().getSettings()).toMatchObject({
      browserSuggestSignInImport: false,
      browserKeepSessionCookies: false,
    });
  });

  it.each(["reject", "failure"])("keeps the opt-out after cleanup %s, and supports retry", async (mode) => {
    const changed = vi.fn(async (_enabled: boolean) => ({ ok: true }));
    if (mode === "reject") changed.mockRejectedValueOnce(new Error("delete failed"));
    else changed.mockImplementationOnce(async () => ({ ok: false, error: "delete failed" }));
    const store = openStore({ onKeepSessionCookiesChanged: changed });
    const listener = vi.fn();
    store.onSettingsChanged(listener);
    await expect(store.updateSettings({ browserKeepSessionCookies: false })).rejects.toThrow("delete failed");
    expect(listener).not.toHaveBeenCalled();
    await store.declineSitePermanently("a", "example.com");
    await store.updateSettings({ browserSuggestSignInImport: false });
    expect(openStore().getSettings()).toMatchObject({
      browserKeepSessionCookies: false,
      browserSuggestSignInImport: false,
      declinedSiteCount: 1,
    });
    expect((await store.updateSettings({ browserKeepSessionCookies: false })).browserKeepSessionCookies).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("cleans up temporary files and propagates a failed rename without committing in memory", async () => {
    const store = openStore();
    mkdirSync(file, { recursive: true });
    await expect(store.declineSitePermanently("p", "example.com")).rejects.toThrow();
    expect(store.getSettings().declinedSiteCount).toBe(0);
    expect(readdirSync(directory)).toEqual(["settings.json"]);
    rmSync(file, { recursive: true });
    await store.declineSitePermanently("p", "example.com");
    expect(openStore().getSettings().declinedSiteCount).toBe(1);
  });
});
