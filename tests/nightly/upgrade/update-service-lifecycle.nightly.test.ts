import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  detectUnsupportedInstallReason,
  UpdateService,
  type PrivateTokenStore,
  type UpdaterDriver,
  type UpdaterDriverEvents,
  type UpdateServiceOptions,
} from "../../../src/main/updater/UpdateService";

const appBundle = "/Applications/Moshi Hub.app";
const executable = (bundle: string) => `${bundle}/Contents/MacOS/Moshi Hub`;
const release = { version: "0.11.3", releaseNotes: "Preserve settings across upgrades" };
const releaseUrl = "https://example.invalid/releases";
const now = Date.parse("2026-12-02T08:00:00Z");
const token = "fixture_private_repository_token_001";

function fakeDriver() {
  let handlers: UpdaterDriverEvents | undefined;
  const driver = {
    configure: vi.fn<UpdaterDriver["configure"]>(),
    setProxy: vi.fn(async () => undefined),
    setPrivateToken: vi.fn<NonNullable<UpdaterDriver["setPrivateToken"]>>(),
    subscribe(events: UpdaterDriverEvents) {
      handlers = events;
      return () => { handlers = undefined; };
    },
    checkForUpdates: vi.fn(async () => undefined),
    downloadUpdate: vi.fn(async () => undefined),
    pauseDownload: vi.fn(async () => undefined),
    resumeDownload: vi.fn(async () => undefined),
    cancelDownload: vi.fn(async () => undefined),
    quitAndInstall: vi.fn(),
  } satisfies UpdaterDriver;
  return {
    driver,
    events() {
      if (!handlers) throw new Error("UpdaterDriver is not subscribed");
      return handlers;
    },
  };
}

function fakePrivateTokenStore(): PrivateTokenStore {
  let saved: string | null = token;
  return {
    async get() { return saved; },
    async set(value) { saved = value; },
    async clear() { saved = null; },
  };
}

describe("updater install location compatibility", () => {
  const translocated = "/private/var/folders/app/AppTranslocation/uuid/d/Moshi Hub.app";
  const dmg = "/Volumes/Moshi Hub/Moshi Hub.app";
  const cases: Array<{ scenario: string; platform: NodeJS.Platform; bundle: string; blocked: string[]; reason?: RegExp }> = [
    { scenario: "App Translocation", platform: "darwin", bundle: translocated, blocked: [], reason: /移至“应用程序”/u },
    { scenario: "read-only DMG", platform: "darwin", bundle: dmg, blocked: ["/Volumes/Moshi Hub"], reason: /只读磁盘映像/u },
    { scenario: "unwritable .app", platform: "darwin", bundle: appBundle, blocked: [appBundle], reason: /没有写入权限/u },
    { scenario: "unwritable parent", platform: "darwin", bundle: appBundle, blocked: ["/Applications"], reason: /没有写入权限/u },
    { scenario: "writable /Applications", platform: "darwin", bundle: appBundle, blocked: [], reason: undefined },
    { scenario: "non-darwin", platform: "linux", bundle: translocated, blocked: [translocated], reason: undefined },
  ];

  it.each(cases)("handles $scenario", ({ platform, bundle, blocked, reason }) => {
    const writable = vi.fn((path: string) => !blocked.includes(path));
    const actual = detectUnsupportedInstallReason(platform, executable(bundle), writable);
    if (reason) expect(actual).toMatch(reason);
    else expect(actual).toBeUndefined();
    if (platform !== "darwin") expect(writable).not.toHaveBeenCalled();
  });
});

describe("UpdateService lifecycle across versions", () => {
  let directory: string;
  let preferencesPath: string;
  const services: UpdateService[] = [];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "moshi-update-nightly-"));
    preferencesPath = join(directory, "updater-preferences.json");
  });

  afterEach(() => {
    services.splice(0).forEach((service) => service.dispose());
    rmSync(directory, { recursive: true, force: true });
  });

  function start(options: Partial<UpdateServiceOptions> = {}) {
    const fake = fakeDriver();
    const service = new UpdateService({
      currentVersion: "0.11.2",
      dataDirectory: directory,
      isPackaged: true,
      development: false,
      platform: "darwin",
      exePath: executable(appBundle),
      isWritablePath: () => true,
      driver: fake.driver,
      privateTokenStore: fakePrivateTokenStore(),
      releasesUrl: releaseUrl,
      initialDelayMs: 0,
      pollIntervalMs: 0,
      now: () => now,
      ...options,
    });
    services.push(service);
    service.start();
    return { service, ...fake };
  }

  it("reports up to date, then offers a new version without downloading in manual mode", async () => {
    const { service, driver, events } = start();
    await service.setPreferences({ autoDownload: false });
    const phases: string[] = [];
    service.onChange(({ phase }) => phases.push(phase));

    driver.checkForUpdates.mockImplementationOnce(async () => { events().onNotAvailable(); });
    expect(await service.checkForUpdates({ manual: true })).toMatchObject({
      phase: "up_to_date", manualCheck: true, lastCheckedAt: new Date(now).toISOString(),
    });
    expect(service.getState().available).toBeUndefined();

    driver.checkForUpdates.mockImplementationOnce(async () => { events().onAvailable(release); });
    expect(await service.checkForUpdates({ manual: true })).toMatchObject({
      phase: "available", available: { ...release, releaseUrl: `${releaseUrl}/tag/v${release.version}` },
    });
    expect(phases).toContain("checking");
    expect(driver.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(driver.downloadUpdate).not.toHaveBeenCalled();
  });

  it("passes the token to the driver and redacts it in network errors from both driver paths", async () => {
    const { service, driver, events } = start();
    await service.setPreferences({ autoDownload: false });
    const rawError = `TLS handshake failed with Bearer ${token}`;
    const publicError = "TLS handshake failed with Bearer [credential omitted]";
    driver.checkForUpdates.mockRejectedValueOnce(new Error(rawError));
    const rejected = await service.checkForUpdates({ manual: true });
    expect(driver.setPrivateToken).toHaveBeenCalledWith(token);
    expect(rejected).toMatchObject({ phase: "error", error: publicError, hasPrivateToken: true });
    expect(JSON.stringify(rejected)).not.toContain(token);

    driver.checkForUpdates.mockImplementationOnce(async () => { events().onError(rawError); });
    const emitted = await service.checkForUpdates({ manual: true });
    expect(emitted).toMatchObject({ phase: "error", error: publicError, lastCheckedAt: new Date(now).toISOString() });
    expect(JSON.stringify(emitted)).not.toContain(token);

    driver.checkForUpdates.mockRejectedValueOnce(new Error(`ENOTFOUND updates.example.invalid token=${token}`));
    expect(await service.checkForUpdates({ manual: true })).toMatchObject({
      phase: "error", error: "无法连接到更新服务器，请检查网络或代理设置。",
    });
    expect(readFileSync(preferencesPath, "utf8")).not.toContain(token);
  });

  it("starts a transfer, pauses, resumes, cancels, and downloads the same release again", async () => {
    const { service, driver, events } = start();
    const progress = { percent: 45, bytesPerSecond: 100, transferred: 450, total: 1000 };
    await service.setPreferences({ autoDownload: false });
    driver.checkForUpdates.mockImplementationOnce(async () => { events().onAvailable(release); });
    await service.checkForUpdates({ manual: true });
    driver.downloadUpdate.mockImplementationOnce(async () => { events().onProgress(progress); });
    expect(await service.downloadUpdate()).toMatchObject({ phase: "downloading", progress });

    const paused = await service.pauseDownload();
    expect(paused).toMatchObject({ phase: "paused", progress: { ...progress, bytesPerSecond: 0 } });
    events().onDownloaded(release);
    expect(service.getState()).toEqual(paused);

    expect(await service.resumeDownload()).toMatchObject({ phase: "downloading", progress: { percent: 0 } });
    events().onProgress({ ...progress, percent: 60, transferred: 600 });
    expect(service.getState().progress).toMatchObject({ percent: 60, transferred: 600 });

    const cancelled = await service.cancelDownload();
    expect(cancelled).toMatchObject({ phase: "available", available: release, progress: undefined, error: undefined });
    events().onDownloaded(release);
    expect(service.getState()).toEqual(cancelled);

    driver.downloadUpdate.mockImplementationOnce(async () => {
      events().onProgress(progress);
      events().onDownloaded(release);
    });
    expect(await service.downloadUpdate()).toMatchObject({
      phase: "downloaded", available: release,
      progress: { percent: 100, bytesPerSecond: 0, transferred: 1000, total: 1000 },
    });
    expect(driver.downloadUpdate).toHaveBeenCalledTimes(2);
    expect(driver.pauseDownload).toHaveBeenCalledTimes(1);
    expect(driver.resumeDownload).toHaveBeenCalledTimes(1);
    expect(driver.cancelDownload).toHaveBeenCalledTimes(1);
  });

  it.each([
    { scenario: "work finishes", force: false },
    { scenario: "the caller confirms", force: true },
  ])("blocks installation during active work, then installs when $scenario", async ({ force }) => {
    const active = { activeExecutions: 2, activeReasons: ["Release verification in progress"] };
    const inspectActiveWork = vi.fn(() => active);
    const quitSteps: string[] = [];
    const prepareForQuit = vi.fn(async () => {
      quitSteps.push("prepare");
      await Promise.resolve();
      quitSteps.push("prepared");
    });
    const { service, driver, events } = start({ inspectActiveWork, prepareForQuit });
    driver.quitAndInstall.mockImplementation(() => { quitSteps.push("quit"); });
    events().onDownloaded(release);

    expect(await service.installAndRestart()).toEqual({ started: false, needsConfirmation: true, ...active });
    expect(service.getState().phase).toBe("downloaded");
    expect(prepareForQuit).not.toHaveBeenCalled();
    expect(driver.quitAndInstall).not.toHaveBeenCalled();

    if (!force) inspectActiveWork.mockReturnValue({ activeExecutions: 0, activeReasons: [] });
    expect(await service.installAndRestart({ force })).toEqual({ started: true });
    expect(service.getState().phase).toBe("installing");
    expect(quitSteps).toEqual(["prepare", "prepared", "quit"]);
  });

  it("normalizes a legacy channel and restores saved preferences in another service", async () => {
    writeFileSync(preferencesPath, JSON.stringify({ channel: "beta", autoDownload: false, dismissedVersion: "0.11.1" }));
    const { service, driver } = start();
    expect(service.getState()).toMatchObject({ channel: "latest", autoDownload: false, dismissedVersion: "0.11.1" });
    expect(JSON.parse(readFileSync(preferencesPath, "utf8"))).toEqual({
      channel: "latest", autoDownload: false, dismissedVersion: "0.11.1", updateDelayDays: 0,
    });
    expect(driver.configure).toHaveBeenLastCalledWith({ autoDownload: false });

    await service.setPreferences({ autoDownload: true });
    service.dismiss(release.version);
    service.dispose();
    const restarted = start({ currentVersion: release.version });
    expect(restarted.service.getState()).toMatchObject({ channel: "latest", autoDownload: true, dismissedVersion: release.version });
    expect(restarted.driver.configure).toHaveBeenLastCalledWith({ autoDownload: true });
    expect(JSON.parse(readFileSync(preferencesPath, "utf8"))).toEqual({
      channel: "latest", autoDownload: true, dismissedVersion: release.version, updateDelayDays: 0,
    });
  });

  it("loads known preferences from a future file and writes the current fields on edit", async () => {
    const contents = '{ "channel": "latest", "autoDownload": false, "dismissedVersion": "0.11.3", "futurePolicy": { "ring": "canary" } }';
    writeFileSync(preferencesPath, contents);
    const { service, driver } = start();
    expect(service.getState()).toMatchObject({ phase: "idle", channel: "latest", autoDownload: false, dismissedVersion: "0.11.3" });
    expect(service.getState()).not.toHaveProperty("futurePolicy");
    expect(driver.configure).toHaveBeenLastCalledWith({ autoDownload: false });
    expect(readFileSync(preferencesPath, "utf8")).toBe(contents);

    await service.setPreferences({ autoDownload: true });
    expect(JSON.parse(readFileSync(preferencesPath, "utf8"))).toEqual({
      channel: "latest", autoDownload: true, dismissedVersion: "0.11.3", updateDelayDays: 0,
    });
  });

  it("uses defaults for truncated preferences and can persist a new preference afterwards", async () => {
    const contents = '{"channel":"latest","autoDownload":';
    writeFileSync(preferencesPath, contents);
    const { service, driver } = start();
    expect(service.getState()).toMatchObject({ phase: "idle", channel: "latest", autoDownload: true });
    expect(driver.configure).toHaveBeenLastCalledWith({ autoDownload: true });
    expect(readFileSync(preferencesPath, "utf8")).toBe(contents);

    await service.setPreferences({ autoDownload: false });
    service.dispose();
    expect(start().service.getState()).toMatchObject({ channel: "latest", autoDownload: false });
  });
});
