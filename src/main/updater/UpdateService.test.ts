import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_RELEASES_URL,
  UpdateService,
  detectUnsupportedInstallReason,
  formatUpdaterError,
  normalizeReleaseNotes,
  type UpdateServiceOptions,
  type UpdaterCheckOptions,
  type UpdaterDriver,
  type UpdaterDriverEvents,
} from "./UpdateService";
import { defaultUpdateChannelForVersion, type UpdateReleaseInfo } from "../../shared/updater-contracts";
import type { NetworkProxySettings } from "../../shared/network/network-proxy";

function createFakeDriver() {
  let events: UpdaterDriverEvents | undefined;
  const configured: Array<{ autoDownload: boolean }> = [];
  const proxies: Array<string | NetworkProxySettings | undefined> = [];
  const tokens: Array<string | undefined> = [];
  const checkForUpdates = vi.fn(async (_options?: UpdaterCheckOptions) => {
    events?.onChecking();
  });
  const downloadUpdate = vi.fn(async (): Promise<void> => undefined);
  const quitAndInstall = vi.fn();

  const driver: UpdaterDriver = {
    releasesUrl: DEFAULT_RELEASES_URL,
    configure(options) {
      configured.push(options);
    },
    async setProxy(proxy) {
      proxies.push(proxy);
    },
    setPrivateToken(token) {
      tokens.push(token);
    },
    subscribe(handlers) {
      events = handlers;
      return () => {
        events = undefined;
      };
    },
    checkForUpdates,
    downloadUpdate,
    pauseDownload: vi.fn(async () => undefined),
    resumeDownload: vi.fn(async () => undefined),
    cancelDownload: vi.fn(async () => undefined),
    quitAndInstall,
  };

  return {
    driver,
    configured,
    proxies,
    tokens,
    checkForUpdates,
    downloadUpdate,
    quitAndInstall,
    emit: () => {
      if (!events) throw new Error("driver not subscribed");
      return events;
    },
  };
}

describe("UpdateService", () => {
  it("only bypasses the updater gate for an unpackaged simulation", () => {
    const options = {
      currentVersion: "0.8.7",
      dataDirectory: makeTempDir(),
      development: false,
      platform: "darwin",
      exePath: "/Volumes/Moshi Hub/Moshi Hub.app/Contents/MacOS/Moshi Hub",
      isWritablePath: () => false,
      driver: createFakeDriver().driver,
      simulate: true,
    } as const;
    const packaged = new UpdateService({ ...options, isPackaged: true });
    const unpackaged = new UpdateService({ ...options, isPackaged: false });
    expect(packaged.getState().phase).toBe("unsupported");
    expect(unpackaged.getState().phase).toBe("idle");
    packaged.dispose();
    unpackaged.dispose();
  });

  const tempDirs: string[] = [];
  const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "moshi-updater-test-"));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    vi.useRealTimers();
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function startedService(fake = createFakeDriver(), timers = false, overrides: Partial<UpdateServiceOptions> = {}) {
    const service = new UpdateService({
      currentVersion: "0.11.1",
      dataDirectory: makeTempDir(),
      isPackaged: true,
      development: false,
      platform: "darwin",
      exePath: "/Applications/Moshi Hub.app/Contents/MacOS/Moshi Hub",
      isWritablePath: () => true,
      driver: fake.driver,
      initialDelayMs: timers ? 100 : 0,
      pollIntervalMs: timers ? 200 : 0,
      focusCheckCooldownMs: 0,
      ...overrides,
    });
    service.start();
    return { service, fake };
  }

  const release = { version: "0.11.2", releaseNotes: "Changes" };
  const progress = { percent: 45, bytesPerSecond: 12600, transferred: 450, total: 1000 };
  const dayMs = 86_400_000;
  const minuteMs = 60_000;
  const releaseAt = Date.parse("2026-12-08T12:00:00.000Z");

  function reportRelease(fake: ReturnType<typeof createFakeDriver>, foundRelease: UpdateReleaseInfo) {
    fake.checkForUpdates.mockImplementation(async (options) => {
      fake.emit().onAvailable(foundRelease);
      if (options?.shouldAutoDownload?.(foundRelease)) await fake.downloadUpdate();
    });
  }

  it("leaves an unconfigured build disabled for both automatic and manual checks", async () => {
    vi.useFakeTimers();
    const fake = createFakeDriver();
    const privateTokenStore = { get: vi.fn(), set: vi.fn(), clear: vi.fn() };
    const { service } = startedService(fake, true, {
      driver: { ...fake.driver, releasesUrl: null },
      releasesUrl: DEFAULT_RELEASES_URL,
      privateTokenStore,
    });
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await service.checkForUpdates({ manual: true })).toMatchObject({
        phase: "disabled", releasesUrl: "", reason: expect.stringContaining("No update repository"),
      });
      await service.setPrivateToken("token");
      await service.clearPrivateToken();
      expect(fake.checkForUpdates).not.toHaveBeenCalled();
      expect(fake.configured).toEqual([]);
      expect(fake.proxies).toEqual([]);
      expect(privateTokenStore.get).not.toHaveBeenCalled();
      expect(privateTokenStore.set).not.toHaveBeenCalled();
      expect(privateTokenStore.clear).not.toHaveBeenCalled();
    } finally {
      service.dispose();
    }
  });

  it("uses the configured driver's release page for both fallback and version links", async () => {
    const fake = createFakeDriver();
    const releasesUrl = "https://github.com/my-org/my-fork/releases";
    const { service } = startedService(fake, false, { driver: { ...fake.driver, releasesUrl } });
    try {
      reportRelease(fake, release);
      const state = await service.checkForUpdates({ manual: true });
      expect(state.releasesUrl).toBe(releasesUrl);
      expect(state.available?.releaseUrl).toBe(`${releasesUrl}/tag/v${release.version}`);
    } finally {
      service.dispose();
    }
  });

  it("blocks background downloads until the release reaches the configured age", async () => {
    let now = releaseAt;
    const { service, fake } = startedService(undefined, false, { now: () => now });
    const availableAt = new Date(releaseAt + 3 * dayMs).toISOString();
    reportRelease(fake, { ...release, releaseDate: new Date(releaseAt).toISOString(), releaseUrl: "https://example.com/new" });

    expect(service.getState().updateDelayDays).toBe(0);
    await service.setPreferences({ updateDelayDays: 3 });
    now = releaseAt + 3 * dayMs - 1;
    expect(await service.checkForUpdates()).toMatchObject({
      phase: "up_to_date", available: undefined, manualCheck: false,
      delayedRelease: { version: release.version, availableAt, releaseUrl: "https://example.com/new" },
    });
    expect(fake.downloadUpdate).not.toHaveBeenCalled();

    now += 1;
    expect(await service.checkForUpdates()).toMatchObject({ phase: "downloading", delayedRelease: undefined });
    expect(fake.downloadUpdate).toHaveBeenCalledOnce();
    service.dispose();
  });

  it.each([undefined, "invalid date"])("persists first seen for releaseDate=%s and restores it on relaunch", async (releaseDate) => {
    const dataDirectory = makeTempDir();
    const first = startedService(undefined, false, { dataDirectory, now: () => releaseAt });
    await first.service.setPreferences({ updateDelayDays: 7 });
    reportRelease(first.fake, { ...release, releaseDate });
    await first.service.checkForUpdates();
    expect(JSON.parse(readFileSync(join(dataDirectory, "updater-preferences.json"), "utf8"))).toMatchObject({
      updateDelayDays: 7, seenReleases: { [release.version]: new Date(releaseAt).toISOString() },
    });
    first.service.dispose();

    const second = startedService(undefined, false, { dataDirectory, now: () => releaseAt + 2 * dayMs });
    reportRelease(second.fake, { ...release, releaseDate });
    expect(await second.service.checkForUpdates()).toMatchObject({
      updateDelayDays: 7, delayedRelease: { availableAt: new Date(releaseAt + 7 * dayMs).toISOString() },
    });
    expect(second.fake.downloadUpdate).not.toHaveBeenCalled();
    expect(await second.service.checkForUpdates({ manual: true })).toMatchObject({
      phase: "downloading", manualCheck: true, delayedRelease: undefined,
    });
    expect(second.fake.downloadUpdate).toHaveBeenCalledOnce();
    second.service.dispose();
  });

  it.each([false, true])("takes over an in-flight check with manual intent (release already announced=%s)", async (announced) => {
    const { service, fake } = startedService(undefined, false, { now: () => releaseAt });
    await service.setPreferences({ updateDelayDays: 3 });
    let finishCheck!: () => void;
    fake.checkForUpdates.mockImplementation(async (options) => {
      if (announced) fake.emit().onAvailable(release);
      await new Promise<void>((resolve) => { finishCheck = resolve; });
      if (!announced) fake.emit().onAvailable(release);
      if (options?.shouldAutoDownload?.(release)) await fake.downloadUpdate();
    });

    const background = service.checkForUpdates();
    await Promise.resolve();
    expect(service.getState().phase).toBe(announced ? "up_to_date" : "checking");
    expect(await service.checkForUpdates({ manual: true })).toMatchObject({ manualCheck: true });
    finishCheck();
    expect(await background).toMatchObject({ phase: "downloading", manualCheck: true, delayedRelease: undefined });
    expect(fake.checkForUpdates).toHaveBeenCalledOnce();
    expect(fake.downloadUpdate).toHaveBeenCalledOnce();
    service.dispose();
  });

  it("respects the automatic download preference even during a manual check", async () => {
    const { service, fake } = startedService(undefined, false, { now: () => releaseAt });
    await service.setPreferences({ updateDelayDays: 7, autoDownload: false });
    reportRelease(fake, release);
    expect(await service.checkForUpdates()).toMatchObject({ phase: "up_to_date", delayedRelease: { version: release.version } });
    expect(await service.checkForUpdates({ manual: true })).toMatchObject({ phase: "available", delayedRelease: undefined });
    expect(fake.downloadUpdate).not.toHaveBeenCalled();
    service.dispose();
  });

  it("uses a delay enabled after release discovery but before the transfer starts", async () => {
    const { service, fake } = startedService(undefined, false, { now: () => releaseAt });
    fake.checkForUpdates.mockImplementation(async (options) => {
      fake.emit().onAvailable(release);
      expect(service.getState().phase).toBe("downloading");
      await service.setPreferences({ updateDelayDays: 3 });
      if (options?.shouldAutoDownload?.(release)) await fake.downloadUpdate();
    });
    expect(await service.checkForUpdates()).toMatchObject({
      phase: "up_to_date", available: undefined, delayedRelease: { version: release.version },
    });
    expect(fake.downloadUpdate).not.toHaveBeenCalled();
    service.dispose();
  });

  it("keeps a background download failure distinct from a metadata check failure", async () => {
    const { service, fake } = startedService();
    reportRelease(fake, release);
    fake.downloadUpdate.mockRejectedValueOnce(new Error("checksum mismatch"));
    expect(await service.checkForUpdates()).toMatchObject({ phase: "error", manualCheck: false, errorStage: "download" });
    service.dispose();
  });

  it("backs off startup and polling failures, blocks focus during backoff, and resets after success", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(releaseAt);
    const { service, fake } = startedService(undefined, false, { initialDelayMs: 100, pollIntervalMs: 240 * minuteMs });
    fake.checkForUpdates.mockRejectedValue(new Error("offline"));
    await vi.advanceTimersByTimeAsync(100);
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(service.getState()).toMatchObject({ phase: "error", manualCheck: false, errorStage: "check" });

    for (const [index, minutes] of [30, 60, 120, 240, 240].entries()) {
      await vi.advanceTimersByTimeAsync(minutes * minuteMs - 1);
      service.onWindowFocused();
      service.onWindowFocused();
      await Promise.resolve();
      expect(fake.checkForUpdates).toHaveBeenCalledTimes(index + 1);
      if (index === 4) fake.checkForUpdates.mockImplementationOnce(async () => { fake.emit().onNotAvailable(); });
      await vi.advanceTimersByTimeAsync(1);
      expect(fake.checkForUpdates).toHaveBeenCalledTimes(index + 2);
    }
    expect(service.getState().phase).toBe("up_to_date");
    await vi.advanceTimersByTimeAsync(240 * minuteMs - 1);
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(30 * minuteMs);
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(8);
    service.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("backs off errors emitted during a focus check and allows a manual check during backoff", async () => {
    vi.useFakeTimers();
    const { service, fake } = startedService(undefined, false, { initialDelayMs: 100, pollIntervalMs: 240 * minuteMs });
    fake.checkForUpdates.mockImplementationOnce(async () => { fake.emit().onError("offline"); });
    service.onWindowFocused();
    await vi.advanceTimersByTimeAsync(100);
    service.onWindowFocused();
    await Promise.resolve();
    expect(fake.checkForUpdates).toHaveBeenCalledOnce();

    fake.checkForUpdates.mockImplementationOnce(async () => { fake.emit().onNotAvailable(); });
    expect(await service.checkForUpdates({ manual: true })).toMatchObject({ phase: "up_to_date", manualCheck: true });
    await vi.advanceTimersByTimeAsync(30 * minuteMs);
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(2);
    service.dispose();
  });

  it("pauses with a frozen snapshot and ignores all late driver callbacks, focus and polls", async () => {
    vi.useFakeTimers();
    const { service, fake } = startedService(undefined, true);
    fake.emit().onAvailable(release);
    fake.emit().onProgress(progress);
    await service.pauseDownload();
    const snapshot = service.getState();
    expect(snapshot).toMatchObject({ phase: "paused", progress: { ...progress, bytesPerSecond: 0 }, autoDownload: true });
    expect(fake.driver.pauseDownload).toHaveBeenCalledTimes(1);
    fake.emit().onProgress({ ...progress, percent: 99 });
    fake.emit().onError("socket hang up");
    fake.emit().onDownloaded(release);
    fake.emit().onChecking();
    fake.emit().onAvailable({ version: "0.11.3" });
    fake.emit().onNotAvailable();
    service.onWindowFocused();
    await service.checkForUpdates({ manual: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(service.getState()).toEqual(snapshot);
    expect(fake.checkForUpdates).not.toHaveBeenCalled();
    await service.setPreferences({ autoDownload: false });
    await service.setPreferences({ autoDownload: true });
    expect(service.getState().phase).toBe("paused");
    service.dispose();
  });

  it.each([false, true])("stops a download (paused=%s), keeps release and permits a fresh download", async (pause) => {
    const { service, fake } = startedService();
    fake.emit().onAvailable(release);
    fake.emit().onProgress(progress);
    if (pause) await service.pauseDownload();
    await service.cancelDownload();
    expect(service.getState()).toMatchObject({ phase: "available", available: release, autoDownload: true });
    expect(service.getState().progress).toBeUndefined();
    expect(service.getState().error).toBeUndefined();
    expect(fake.driver.cancelDownload).toHaveBeenCalledTimes(1);
    fake.emit().onProgress(progress);
    fake.emit().onDownloaded(release);
    fake.emit().onError("cancelled");
    expect(service.getState().phase).toBe("available");
    fake.downloadUpdate.mockImplementation(async () => { fake.emit().onDownloaded(release); });
    await service.downloadUpdate();
    expect(service.getState().phase).toBe("downloaded");
    service.dispose();
  });

  it("resumes from zero, ignores a prior download rejection and completes", async () => {
    const { service, fake } = startedService();
    await service.setPreferences({ autoDownload: false });
    fake.emit().onAvailable(release);
    let rejectOld!: (error: Error) => void;
    fake.downloadUpdate.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectOld = reject; }));
    const old = service.downloadUpdate();
    fake.emit().onProgress(progress);
    await service.pauseDownload();
    const resumed = service.resumeDownload();
    expect(service.getState()).toMatchObject({ phase: "downloading", progress: { percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 } });
    rejectOld(new Error("cancelled"));
    await old;
    expect(service.getState().phase).toBe("downloading");
    fake.emit().onProgress({ ...progress, percent: 60 });
    fake.emit().onDownloaded(release);
    await resumed;
    expect(fake.driver.resumeDownload).toHaveBeenCalledTimes(1);
    expect(service.getState()).toMatchObject({ phase: "downloaded", progress: { percent: 100 }, error: undefined });
    service.dispose();
  });

  it.each(["pause", "cancel"] as const)("ignores rejection of an auto-download started by a check after %s", async (action) => {
    const { service, fake } = startedService();
    let rejectCheck!: (error: Error) => void;
    fake.checkForUpdates.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      rejectCheck = reject;
      fake.emit().onAvailable(release);
    }));
    const checking = service.checkForUpdates();
    await Promise.resolve();
    if (action === "pause") await service.pauseDownload();
    else await service.cancelDownload();
    rejectCheck(new Error("Request has been aborted"));
    await checking;
    expect(service.getState().phase).toBe(action === "pause" ? "paused" : "available");
    expect(service.getState().error).toBeUndefined();
    service.dispose();
  });

  it("handles pause before progress and ignores repeated or invalid control actions", async () => {
    const { service, fake } = startedService();
    await service.pauseDownload();
    await service.resumeDownload();
    await service.cancelDownload();
    expect(fake.driver.pauseDownload).not.toHaveBeenCalled();
    expect(fake.driver.resumeDownload).not.toHaveBeenCalled();
    expect(fake.driver.cancelDownload).not.toHaveBeenCalled();
    fake.emit().onAvailable(release);
    await service.pauseDownload();
    await service.pauseDownload();
    expect(fake.driver.pauseDownload).toHaveBeenCalledTimes(1);
    expect(service.getState().progress).toEqual({ percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 });
    await service.resumeDownload();
    await service.resumeDownload();
    expect(fake.driver.resumeDownload).toHaveBeenCalledTimes(1);
    fake.emit().onDownloaded(release);
    await service.cancelDownload();
    expect(service.getState().phase).toBe("downloaded");
    service.dispose();
  });

  it.each(["pause", "cancel"] as const)("does not start a manual transfer interrupted by %s during its initial state notification", async (action) => {
    const { service, fake } = startedService();
    await service.setPreferences({ autoDownload: false });
    fake.emit().onAvailable(release);
    const off = service.onChange((state) => {
      if (state.phase === "downloading") {
        if (action === "pause") void service.pauseDownload();
        else void service.cancelDownload();
      }
    });
    await service.downloadUpdate();
    expect(fake.downloadUpdate).not.toHaveBeenCalled();
    expect(service.getState().phase).toBe(action === "pause" ? "paused" : "available");
    off();
    service.dispose();
  });

  it("reports a genuine resumed download failure", async () => {
    const { service, fake } = startedService();
    fake.emit().onAvailable(release);
    await service.pauseDownload();
    vi.mocked(fake.driver.resumeDownload).mockRejectedValueOnce(new Error("ERR_CHECKSUM_MISMATCH"));
    await service.resumeDownload();
    expect(service.getState()).toMatchObject({ phase: "error", error: "ERR_CHECKSUM_MISMATCH" });
    service.dispose();
  });

  it("keeps native installation errors visible after starting installation", async () => {
    const { service, fake } = startedService();
    fake.emit().onDownloaded(release);
    await service.installAndRestart();
    fake.emit().onError("Code signature did not pass validation");
    expect(service.getState().phase).toBe("error");
    expect(service.getState().error).toContain("签名校验");
    expect(service.getState().errorStage).toBe("install");
    service.dispose();
  });

  it("guards immediate restart installs when quitAndInstall throws or never takes over", async () => {
    vi.useFakeTimers();
    const throwing = startedService(undefined, false, { installOnQuitHandoffTimeoutMs: 2_000 });
    throwing.fake.emit().onDownloaded(release);
    throwing.fake.quitAndInstall.mockImplementationOnce(() => { throw new Error("installer handoff failed"); });
    expect(await throwing.service.installAndRestart({ force: true })).toEqual({
      started: false, error: "installer handoff failed",
    });
    expect(throwing.service.getState()).toMatchObject({ phase: "error", errorStage: "install", error: "installer handoff failed" });
    throwing.service.dispose();

    const stalled = startedService(undefined, false, { installOnQuitHandoffTimeoutMs: 2_000 });
    stalled.fake.emit().onDownloaded(release);
    expect(await stalled.service.installAndRestart({ force: true })).toEqual({ started: true });
    expect(stalled.service.getState().phase).toBe("installing");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(stalled.service.getState().phase).toBe("installing");
    await vi.advanceTimersByTimeAsync(1);
    expect(stalled.service.getState()).toMatchObject({
      phase: "error", errorStage: "install", error: expect.stringContaining("未能接管应用"),
    });
    stalled.service.dispose();
  });

  it("only schedules a ready update and can cancel the pending quit install", async () => {
    const { service, fake } = startedService();
    const changed = vi.fn();
    const off = service.onChange(changed);
    expect(service.scheduleInstallOnQuit().installOnQuitPending).toBe(false);
    fake.emit().onDownloaded(release);
    expect(service.scheduleInstallOnQuit().installOnQuitPending).toBe(true);
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ installOnQuitPending: true }));
    expect(service.cancelInstallOnQuit().installOnQuitPending).toBe(false);
    expect(await service.runPendingInstallOnQuit()).toBe(false);
    expect(fake.quitAndInstall).not.toHaveBeenCalled();
    off();
    service.dispose();
  });

  it("rechecks active work at quit and falls back to normal shutdown when blocked", async () => {
    const inspectActiveWork = vi.fn(() => ({ activeExecutions: 0, activeReasons: ["正在运行的会话"] }));
    const prepareForQuit = vi.fn(async () => undefined);
    const { service, fake } = startedService(undefined, false, { inspectActiveWork, prepareForQuit });
    fake.emit().onDownloaded(release);
    service.scheduleInstallOnQuit();
    expect(inspectActiveWork).not.toHaveBeenCalled();
    expect(await service.runPendingInstallOnQuit()).toBe(false);
    expect(inspectActiveWork).toHaveBeenCalledOnce();
    expect(prepareForQuit).not.toHaveBeenCalled();
    expect(fake.quitAndInstall).not.toHaveBeenCalled();
    expect(service.getState()).toMatchObject({ phase: "downloaded", installOnQuitPending: false });
    service.dispose();
  });

  it("prepares once across quit and restart requests and runs the installer without restarting", async () => {
    let finishPreparing!: () => void;
    const prepareForQuit = vi.fn(() => new Promise<void>((resolve) => { finishPreparing = resolve; }));
    const { service, fake } = startedService(undefined, false, { prepareForQuit });
    fake.emit().onDownloaded(release);
    service.scheduleInstallOnQuit();

    const quit = service.runPendingInstallOnQuit();
    expect(service.getState()).toMatchObject({ phase: "installing", installOnQuitPending: false });
    expect(await service.runPendingInstallOnQuit()).toBe(false);
    expect(await service.installAndRestart()).toEqual({ started: true });
    expect(prepareForQuit).toHaveBeenCalledOnce();
    expect(fake.quitAndInstall).not.toHaveBeenCalled();

    finishPreparing();
    expect(await quit).toBe(true);
    expect(fake.quitAndInstall).toHaveBeenCalledExactlyOnceWith({ restart: false });
    service.dispose();
  });

  it("allows ordinary quit if preparing a scheduled installation fails", async () => {
    const prepareForQuit = vi.fn(async () => { throw new Error("shutdown failed"); });
    const { service, fake } = startedService(undefined, false, { prepareForQuit });
    fake.emit().onDownloaded(release);
    service.scheduleInstallOnQuit();
    expect(await service.runPendingInstallOnQuit()).toBe(false);
    expect(fake.quitAndInstall).not.toHaveBeenCalled();
    expect(service.getState()).toMatchObject({ phase: "error", errorStage: "install", installOnQuitPending: false });
    service.dispose();
  });

  it("allows ordinary quit if the driver reports a synchronous installer failure", async () => {
    const { service, fake } = startedService();
    fake.emit().onDownloaded(release);
    fake.quitAndInstall.mockImplementationOnce(() => { fake.emit().onError("installer failed"); });
    service.scheduleInstallOnQuit();
    expect(await service.runPendingInstallOnQuit()).toBe(false);
    expect(service.getState()).toMatchObject({ phase: "error", errorStage: "install", error: "installer failed" });
    service.dispose();
  });

  it("invokes onInstallOnQuitFallback if an asynchronous installer error or handoff timeout occurs after quitAndInstall", async () => {
    vi.useFakeTimers();
    const onFallback = vi.fn();
    const { service, fake } = startedService(undefined, false, {
      onInstallOnQuitFallback: onFallback,
      installOnQuitHandoffTimeoutMs: 2_000,
    });
    fake.emit().onDownloaded(release);
    service.scheduleInstallOnQuit();
    expect(await service.runPendingInstallOnQuit()).toBe(true);
    expect(onFallback).not.toHaveBeenCalled();

    // Asynchronous Squirrel signature error arrives after quitAndInstall() returned.
    fake.emit().onError("Code signature did not pass validation");
    expect(service.getState()).toMatchObject({ phase: "error", errorStage: "install" });
    expect(onFallback).toHaveBeenCalledTimes(1);
    service.dispose();

    // Handoff timeout fallback when Squirrel never exits or emits an error.
    const onTimeoutFallback = vi.fn();
    const second = startedService(undefined, false, {
      onInstallOnQuitFallback: onTimeoutFallback,
      installOnQuitHandoffTimeoutMs: 2_000,
    });
    second.fake.emit().onDownloaded(release);
    second.service.scheduleInstallOnQuit();
    expect(await second.service.runPendingInstallOnQuit()).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onTimeoutFallback).toHaveBeenCalledTimes(1);
    expect(second.service.getState()).toMatchObject({ phase: "error", errorStage: "install" });
    second.service.dispose();

    // Normal Squirrel quit disposes UpdateService and cancels the watchdog without fallback.
    const onCleanFallback = vi.fn();
    const third = startedService(undefined, false, {
      onInstallOnQuitFallback: onCleanFallback,
      installOnQuitHandoffTimeoutMs: 2_000,
    });
    third.fake.emit().onDownloaded(release);
    third.service.scheduleInstallOnQuit();
    expect(await third.service.runPendingInstallOnQuit()).toBe(true);
    third.service.dispose();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onCleanFallback).not.toHaveBeenCalled();
  });

  it("exits checking cleanly when switching updateDelayDays to never mid-check and allows subsequent manual checks", async () => {
    let finishFirstCheck!: () => void;
    const { service, fake } = startedService();
    fake.checkForUpdates.mockImplementationOnce(async () => {
      fake.emit().onChecking();
      await new Promise<void>((resolve) => { finishFirstCheck = resolve; });
      fake.emit().onAvailable(release);
    });
    const background = service.checkForUpdates({ manual: false });
    await vi.waitFor(() => expect(service.getState().phase).toBe("checking"));

    await service.setPreferences({ updateDelayDays: "never" });
    expect(service.getState().phase).toBe("idle");

    finishFirstCheck();
    await background;
    expect(service.getState().phase).toBe("idle");

    await service.setPreferences({ updateDelayDays: 0 });
    fake.checkForUpdates.mockImplementationOnce(async () => {
      fake.emit().onChecking();
      fake.emit().onNotAvailable();
    });
    const manual = await service.checkForUpdates({ manual: true });
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(manual.phase).toBe("up_to_date");
    service.dispose();
  });

  it("always defaults every version to the stable latest channel", () => {
    expect(defaultUpdateChannelForVersion("0.8.7")).toBe("latest");
    expect(defaultUpdateChannelForVersion("0.8.8-beta.1")).toBe("latest");
    expect(defaultUpdateChannelForVersion("1.0.0-rc.1")).toBe("latest");
    expect(defaultUpdateChannelForVersion("1.0.0")).toBe("latest");
  });

  it("silently migrates legacy beta channel preferences to latest on load", () => {
    const dir = makeTempDir();
    const prefsPath = join(dir, "updater-preferences.json");
    writeFileSync(prefsPath, JSON.stringify({ autoDownload: false, channel: "beta", dismissedVersion: "0.8.7" }), "utf8");
    const fake = createFakeDriver();
    const service = new UpdateService({
      currentVersion: "0.8.7",
      dataDirectory: dir,
      isPackaged: true,
      development: false,
      platform: "darwin",
      exePath: "/Applications/Moshi Hub.app/Contents/MacOS/Moshi Hub",
      isWritablePath: () => true,
      driver: fake.driver,
      initialDelayMs: 0,
      pollIntervalMs: 0,
    });
    expect(service.getState().channel).toBe("latest");
    expect(service.getState().autoDownload).toBe(false);
    expect(JSON.parse(readFileSync(prefsPath, "utf8"))).toEqual({
      autoDownload: false,
      channel: "latest",
      updateDelayDays: 0,
      dismissedVersion: "0.8.7",
    });
    service.dispose();
  });

  it("disables updates in development or unpackaged runs", async () => {
    const fake = createFakeDriver();
    const service = new UpdateService({
      currentVersion: "0.8.7",
      dataDirectory: makeTempDir(),
      isPackaged: false,
      development: true,
      platform: "darwin",
      exePath: "/Applications/Moshi Hub.app/Contents/MacOS/Moshi Hub",
      driver: fake.driver,
    });
    service.start();
    const state = await service.checkForUpdates({ manual: true });
    expect(state.phase).toBe("disabled");
    expect(fake.checkForUpdates).not.toHaveBeenCalled();
    service.dispose();
  });

  it("detects macOS App Translocation and read-only mounted DMGs", () => {
    expect(
      detectUnsupportedInstallReason(
        "darwin",
        "/private/var/folders/xx/AppTranslocation/1234/d/Moshi Hub.app/Contents/MacOS/Moshi Hub",
      ),
    ).toContain("应用程序");
    expect(
      detectUnsupportedInstallReason(
        "darwin",
        "/Volumes/Moshi Hub 0.8.7/Moshi Hub.app/Contents/MacOS/Moshi Hub",
        () => false,
      ),
    ).toContain("只读磁盘映像");
    expect(
      detectUnsupportedInstallReason(
        "darwin",
        "/Applications/Moshi Hub.app/Contents/MacOS/Moshi Hub",
        () => true,
      ),
    ).toBeUndefined();
  });

  it("transitions through checking -> downloading -> downloaded and persists dismissed version", async () => {
    const dir = makeTempDir();
    const fake = createFakeDriver();
    const service = new UpdateService({
      currentVersion: "0.8.7",
      dataDirectory: dir,
      isPackaged: true,
      development: false,
      platform: "darwin",
      exePath: "/Applications/Moshi Hub.app/Contents/MacOS/Moshi Hub",
      isWritablePath: () => true,
      driver: fake.driver,
      initialDelayMs: 0,
      pollIntervalMs: 0,
    });
    service.start();

    await service.checkForUpdates({ manual: true });
    expect(service.getState().phase).toBe("checking");

    fake.emit().onAvailable({ version: "0.8.8", releaseNotes: "New features" });
    expect(service.getState().phase).toBe("downloading");
    expect(service.getState().available?.version).toBe("0.8.8");

    fake.emit().onProgress({ percent: 60, bytesPerSecond: 5_000_000, transferred: 600, total: 1000 });
    expect(service.getState().progress?.percent).toBe(60);

    fake.emit().onDownloaded({ version: "0.8.8", releaseNotes: "New features" });
    expect(service.getState().phase).toBe("downloaded");

    service.dismiss("0.8.8");
    expect(service.getState().dismissedVersion).toBe("0.8.8");
    service.dispose();

    // Reloading preferences keeps dismissedVersion and stable latest channel.
    const reloaded = new UpdateService({
      currentVersion: "0.8.7",
      dataDirectory: dir,
      isPackaged: true,
      development: false,
      platform: "darwin",
      exePath: "/Applications/Moshi Hub.app/Contents/MacOS/Moshi Hub",
      isWritablePath: () => true,
      driver: fake.driver,
      initialDelayMs: 0,
      pollIntervalMs: 0,
    });
    expect(reloaded.getState().dismissedVersion).toBe("0.8.8");
    expect(reloaded.getState().channel).toBe("latest");
    reloaded.dispose();
  });

  it("asks for confirmation when active Bot executions exist, then shuts down before quitAndInstall", async () => {
    const fake = createFakeDriver();
    const callOrder: string[] = [];
    const prepareForQuit = vi.fn(async () => {
      callOrder.push("prepareForQuit");
    });
    fake.quitAndInstall.mockImplementation(() => {
      callOrder.push("quitAndInstall");
    });

    const service = new UpdateService({
      currentVersion: "0.8.7",
      dataDirectory: makeTempDir(),
      isPackaged: true,
      development: false,
      platform: "darwin",
      exePath: "/Applications/Moshi Hub.app/Contents/MacOS/Moshi Hub",
      isWritablePath: () => true,
      driver: fake.driver,
      initialDelayMs: 0,
      pollIntervalMs: 0,
      inspectActiveWork: () => ({
        activeExecutions: 2,
        activeReasons: ["2 个正在推进的 Bot 任务"],
      }),
      prepareForQuit,
    });
    service.start();
    fake.emit().onDownloaded({ version: "0.8.8" });

    const firstAttempt = await service.installAndRestart({ force: false });
    expect(firstAttempt).toEqual({
      started: false,
      needsConfirmation: true,
      activeExecutions: 2,
      activeReasons: ["2 个正在推进的 Bot 任务"],
    });
    expect(prepareForQuit).not.toHaveBeenCalled();
    expect(fake.quitAndInstall).not.toHaveBeenCalled();

    const confirmed = await service.installAndRestart({ force: true });
    expect(confirmed).toEqual({ started: true });
    expect(service.getState().phase).toBe("installing");
    expect(fake.quitAndInstall).toHaveBeenCalledExactlyOnceWith({ restart: true });
    expect(callOrder).toEqual(["prepareForQuit", "quitAndInstall"]);
    service.dispose();
  });

  it("syncs proxy updates and persists autoDownload preference on latest channel", async () => {
    const fake = createFakeDriver();
    const service = new UpdateService({
      currentVersion: "0.8.7",
      dataDirectory: makeTempDir(),
      isPackaged: true,
      development: false,
      platform: "darwin",
      exePath: "/Applications/Moshi Hub.app/Contents/MacOS/Moshi Hub",
      isWritablePath: () => true,
      driver: fake.driver,
      initialDelayMs: 0,
      pollIntervalMs: 0,
    });
    service.start();
    await service.setProxy("http://127.0.0.1:7890");
    expect(fake.proxies.at(-1)).toBe("http://127.0.0.1:7890");

    await service.setPreferences({ autoDownload: false });
    expect(service.getState().channel).toBe("latest");
    expect(service.getState().autoDownload).toBe(false);
    expect(fake.configured.at(-1)).toEqual({ autoDownload: false });
    expect(fake.checkForUpdates).not.toHaveBeenCalled();

    await service.setPreferences({ updateDelayDays: "never" });
    expect(service.getState().updateDelayDays).toBe("never");
    service.onWindowFocused();
    await service.checkForUpdates({ manual: false });
    expect(fake.checkForUpdates).not.toHaveBeenCalled();
    await service.checkForUpdates({ manual: true });
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it("normalizes HTML release notes and translates common network/signature errors", () => {
    expect(normalizeReleaseNotes("<p>Hello <b>world</b></p>")).toBe("Hello world");
    expect(formatUpdaterError(new Error("net::ERR_INTERNET_DISCONNECTED"))).toContain("网络");
    expect(formatUpdaterError(new Error("net::ERR_NAME_NOT_RESOLVED"))).toContain("无法连接到更新服务器");
    const closedStack = "Error: net::ERR_CONNECTION_CLOSED at SimpleURLLoaderWrapper.<anonymous> (node:electron/js2c/browser_init:1:138163) at SimpleURLLoaderWrapper.emit (node:events:514:28)";
    const formattedClosed = formatUpdaterError(closedStack);
    expect(formattedClosed).toContain("连接更新服务器中断");
    expect(formattedClosed).not.toContain("SimpleURLLoaderWrapper");
    expect(formatUpdaterError("net::ERR_CERT_AUTHORITY_INVALID")).toContain("证书校验失败");
    const unknownWithStack = formatUpdaterError("Error: Unexpected manifest schema\n    at SimpleURLLoaderWrapper.<anonymous> (node:electron/js2c/browser_init:1:138163)");
    expect(unknownWithStack).toBe("Unexpected manifest schema");
    expect(formatUpdaterError(new Error("Code signature at URL did not pass validation"))).toContain("签名校验");
    expect(formatUpdaterError(new Error("401 Bad credentials"))).toContain("GitHub Token");
  });

  it("loads, saves, and clears private GitHub token via Keychain store", async () => {
    const fake = createFakeDriver();
    let stored: string | null = null;
    const service = new UpdateService({
      currentVersion: "0.8.7",
      dataDirectory: makeTempDir(),
      isPackaged: true,
      development: false,
      platform: "darwin",
      exePath: "/Applications/Moshi Hub.app/Contents/MacOS/Moshi Hub",
      isWritablePath: () => true,
      driver: fake.driver,
      initialDelayMs: 0,
      pollIntervalMs: 0,
      privateTokenStore: {
        get: async () => stored,
        set: async (token) => { stored = token; },
        clear: async () => { stored = null; },
      },
    });
    service.start();

    await service.setPrivateToken("ghp_example_secret_token");
    expect(stored).toBe("ghp_example_secret_token");
    expect(service.getState().hasPrivateToken).toBe(true);
    expect(fake.tokens.at(-1)).toBe("ghp_example_secret_token");
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(1);

    await service.clearPrivateToken();
    expect(stored).toBeNull();
    expect(service.getState().hasPrivateToken).toBe(false);
    expect(fake.tokens.at(-1)).toBeUndefined();
    service.dispose();
  });
});
