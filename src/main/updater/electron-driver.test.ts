import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CancellationError, CancellationToken, HttpError } from "builder-util-runtime";
import { formatUpdaterError, type UpdaterDriverEvents } from "./UpdateService";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CancellableElectronHttpExecutor } from "./cancellable-http-executor";

const { fakeAutoUpdater, setFeedURL } = vi.hoisted(() => {
  let storedChannel: string | null = null;
  const setFeedURL = vi.fn();
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  const fakeAutoUpdater = {
    autoInstallOnAppQuit: true,
    autoRunAppAfterInstall: false,
    autoDownload: false,
    disableDifferentialDownload: false,
    allowPrerelease: false,
    allowDowngrade: false,
    logger: null as unknown,
    netSession: null as unknown,
    get channel(): string | null {
      return storedChannel;
    },
    set channel(value: string | null) {
      if (storedChannel != null) {
        if (typeof value !== "string") {
          throw new Error(`Channel must be a string, but got: ${String(value)}`);
        }
        if (value.length === 0) {
          throw new Error("Channel must be not an empty string");
        }
      }
      storedChannel = value;
      this.allowDowngrade = true;
    },
    setFeedURL,
    on: vi.fn((event: string, listener: (...args: any[]) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
    }),
    removeListener: vi.fn((event: string, listener: (...args: any[]) => void) => { listeners.get(event)?.delete(listener); }),
    emit(event: string, ...args: any[]) { for (const listener of listeners.get(event) ?? []) listener(...args); },
    resetListeners() { listeners.clear(); },
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn(),
  };
  return { fakeAutoUpdater, setFeedURL };
});

vi.mock("electron-updater", () => ({
  default: { autoUpdater: fakeAutoUpdater },
}));

import { resolveProductIdentity } from "../runtime-profile";
import { createElectronUpdaterDriver, createSimulatedUpdaterDriver } from "./electron-driver";

const releasesUrl = "https://github.com/MisterRaindrop/ELO/releases";
const officialSource = { updateRepository: { owner: "MisterRaindrop", repo: "ELO" } };
const release = { version: "0.11.2" };
const progress = { percent: 45, bytesPerSecond: 1200, transferred: 450, total: 1000, delta: 450 };
function events(): UpdaterDriverEvents {
  return { onChecking: vi.fn(), onAvailable: vi.fn(), onNotAvailable: vi.fn(), onProgress: vi.fn(), onDownloaded: vi.fn(), onError: vi.fn() };
}
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.clearAllMocks();
  fakeAutoUpdater.resetListeners();
  fakeAutoUpdater.checkForUpdates.mockReset();
  fakeAutoUpdater.downloadUpdate.mockReset();
});
afterEach(() => { vi.useRealTimers(); });

describe("createElectronUpdaterDriver", () => {
  it("configures the canonical public feed before any Keychain lookup", () => {
    const driver = createElectronUpdaterDriver();
    driver.setPrivateToken?.(undefined);
    expect(setFeedURL).toHaveBeenCalledExactlyOnceWith({
      provider: "github",
      owner: "MisterRaindrop",
      repo: "ELO",
      private: false,
      vPrefixedTagName: true,
    });
  });

  it("uses the fork repository and tag format for public and private updates", async () => {
    const driver = createElectronUpdaterDriver({
      updateRepository: { owner: "fork-org", repo: "elo-fork", vPrefixedTagName: false },
    });
    const publicFeed = {
      provider: "github", owner: "fork-org", repo: "elo-fork", vPrefixedTagName: false, private: false,
    };
    expect(setFeedURL).toHaveBeenCalledExactlyOnceWith(publicFeed);
    expect(driver.releasesUrl).toBe("https://github.com/fork-org/elo-fork/releases");
    driver.setPrivateToken?.("fork-token");
    expect(setFeedURL).toHaveBeenLastCalledWith({ ...publicFeed, private: true, token: "fork-token" });
    driver.setPrivateToken?.(undefined);
    expect(setFeedURL).toHaveBeenLastCalledWith(publicFeed);

    const handlers = events();
    const unsubscribe = driver.subscribe(handlers);
    fakeAutoUpdater.checkForUpdates.mockImplementation(async () => {
      fakeAutoUpdater.emit("update-available", release);
    });
    try {
      await driver.checkForUpdates();
      expect(handlers.onAvailable).toHaveBeenCalledWith({
        ...release,
        releaseUrl: "https://github.com/fork-org/elo-fork/releases/tag/0.11.2",
      });
    } finally {
      unsubscribe();
    }
  });

  it("does not initialize, check or install native updates for a fork without a repository", async () => {
    const driver = createElectronUpdaterDriver(resolveProductIdentity({
      packageMetadata: { name: "fork" },
      env: {},
    }));
    const unsubscribe = driver.subscribe(events());
    driver.configure({ autoDownload: true });
    driver.setPrivateToken?.("token");
    await driver.checkForUpdates();
    await driver.downloadUpdate();
    driver.quitAndInstall();
    unsubscribe();
    expect(driver.releasesUrl).toBeNull();
    expect(setFeedURL).not.toHaveBeenCalled();
    expect(fakeAutoUpdater.on).not.toHaveBeenCalled();
    expect(fakeAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(fakeAutoUpdater.downloadUpdate).not.toHaveBeenCalled();
    expect(fakeAutoUpdater.quitAndInstall).not.toHaveBeenCalled();
  });

  it("keeps HTTP status while omitting response data from updater logs and errors", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      createElectronUpdaterDriver(officialSource);
      const error = new HttpError(503, '503 Service Unavailable\nprivate response body\nHeaders: {"set-cookie":"fixture-session-cookie"}');
      const logger = fakeAutoUpdater.logger as { error(...args: unknown[]): void };
      logger.error(`Error: unable to check release: ${error.stack}`);
      expect(log).toHaveBeenCalledWith("[updater]", "HTTP 503");
      expect(formatUpdaterError(error)).toBe("HTTP 503");
    } finally {
      log.mockRestore();
    }
  });

  it("always configures stable latest channel with prerelease and downgrade disabled across token updates", () => {
    const driver = createElectronUpdaterDriver(officialSource);

    driver.configure({ autoDownload: true });
    expect(fakeAutoUpdater.channel).toBe("latest");
    expect(fakeAutoUpdater.allowPrerelease).toBe(false);
    expect(fakeAutoUpdater.allowDowngrade).toBe(false);

    expect(() => driver.setPrivateToken?.("ghp_secret_token")).not.toThrow();
    expect(setFeedURL).toHaveBeenLastCalledWith({
      provider: "github",
      owner: "MisterRaindrop",
      repo: "ELO",
      private: true,
      token: "ghp_secret_token",
      vPrefixedTagName: true,
    });
    expect(fakeAutoUpdater.channel).toBe("latest");
    expect(fakeAutoUpdater.allowPrerelease).toBe(false);
    expect(fakeAutoUpdater.allowDowngrade).toBe(false);
    expect(fakeAutoUpdater.disableDifferentialDownload).toBe(true);

    driver.configure({ autoDownload: false });
    expect(fakeAutoUpdater.autoDownload).toBe(false);
    expect(fakeAutoUpdater.channel).toBe("latest");
    expect(fakeAutoUpdater.allowPrerelease).toBe(false);
    expect(fakeAutoUpdater.allowDowngrade).toBe(false);

    expect(() => driver.setPrivateToken?.(undefined)).not.toThrow();
    expect(setFeedURL).toHaveBeenLastCalledWith({
      provider: "github",
      owner: "MisterRaindrop",
      repo: "ELO",
      private: false,
      vPrefixedTagName: true,
    });
    expect(fakeAutoUpdater.channel).toBe("latest");
    expect(fakeAutoUpdater.allowPrerelease).toBe(false);
    expect(fakeAutoUpdater.allowDowngrade).toBe(false);
    expect(fakeAutoUpdater.disableDifferentialDownload).toBe(true);
  });

  it("owns a token for automatic downloads and can pause, resume and complete without errors", async () => {
    const driver = createElectronUpdaterDriver(officialSource);
    const handlers = events();
    const off = driver.subscribe(handlers);
    driver.configure({ autoDownload: true });
    fakeAutoUpdater.checkForUpdates.mockImplementation(async () => {
      fakeAutoUpdater.emit("checking-for-update");
      fakeAutoUpdater.emit("update-available", release);
      return { isUpdateAvailable: true };
    });
    let token!: CancellationToken;
    fakeAutoUpdater.downloadUpdate.mockImplementationOnce((input: CancellationToken) => {
      token = input;
      return input.createPromise(() => { fakeAutoUpdater.emit("download-progress", progress); });
    });
    const checking = driver.checkForUpdates();
    await vi.waitFor(() => expect(token).toBeInstanceOf(CancellationToken));
    expect(fakeAutoUpdater.autoDownload).toBe(false);
    expect(handlers.onAvailable).toHaveBeenCalledWith(expect.objectContaining(release));
    expect(handlers.onProgress).toHaveBeenCalledTimes(1);
    await driver.pauseDownload();
    expect(token.cancelled).toBe(true);
    fakeAutoUpdater.emit("update-cancelled", release);
    fakeAutoUpdater.emit("download-progress", progress);
    fakeAutoUpdater.emit("update-downloaded", release);
    fakeAutoUpdater.emit("error", new Error("aborted"));
    await checking;
    expect(handlers.onError).not.toHaveBeenCalled();
    expect(handlers.onProgress).toHaveBeenCalledTimes(1);
    expect(handlers.onDownloaded).not.toHaveBeenCalled();
    fakeAutoUpdater.downloadUpdate.mockImplementationOnce(async (fresh: CancellationToken) => {
      expect(fresh).not.toBe(token);
      expect(fresh.cancelled).toBe(false);
      fakeAutoUpdater.emit("download-progress", { ...progress, percent: 100 });
      fakeAutoUpdater.emit("update-downloaded", release);
    });
    await driver.resumeDownload();
    expect(handlers.onDownloaded).toHaveBeenCalledTimes(1);
    off();
  });

  it("consults the release policy after the native check and never downloads a deferred release", async () => {
    const driver = createElectronUpdaterDriver(officialSource);
    const handlers = events();
    driver.subscribe(handlers);
    driver.configure({ autoDownload: true });
    const updateInfo = { ...release, releaseDate: "2026-12-08T12:00:00.000Z" };
    const check = deferred<{ isUpdateAvailable: boolean; updateInfo: typeof updateInfo }>();
    fakeAutoUpdater.checkForUpdates.mockImplementationOnce(() => {
      fakeAutoUpdater.emit("update-available", updateInfo);
      return check.promise;
    });
    const shouldAutoDownload = vi.fn(() => false);
    const task = driver.checkForUpdates({ shouldAutoDownload });
    await Promise.resolve();
    expect(handlers.onAvailable).toHaveBeenCalledOnce();
    expect(shouldAutoDownload).not.toHaveBeenCalled();
    expect(fakeAutoUpdater.downloadUpdate).not.toHaveBeenCalled();

    check.resolve({ isUpdateAvailable: true, updateInfo });
    await task;
    expect(shouldAutoDownload).toHaveBeenCalledExactlyOnceWith({ ...updateInfo, releaseUrl: `${releasesUrl}/tag/v0.11.2` });
    expect(fakeAutoUpdater.downloadUpdate).not.toHaveBeenCalled();

    shouldAutoDownload.mockReturnValue(true);
    fakeAutoUpdater.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo });
    await driver.checkForUpdates({ shouldAutoDownload });
    expect(fakeAutoUpdater.downloadUpdate).toHaveBeenCalledExactlyOnceWith(expect.any(CancellationToken));
  });

  it.each(["pause", "cancel"] as const)("supports %s between update-available and the automatic download starting", async (action) => {
    const driver = createElectronUpdaterDriver(officialSource);
    const handlers = events();
    driver.subscribe(handlers);
    driver.configure({ autoDownload: true });
    const check = deferred<{ isUpdateAvailable: boolean }>();
    fakeAutoUpdater.checkForUpdates.mockImplementation(() => {
      fakeAutoUpdater.emit("update-available", release);
      return check.promise;
    });
    const task = driver.checkForUpdates();
    await Promise.resolve();
    if (action === "pause") await driver.pauseDownload();
    else await driver.cancelDownload();
    check.resolve({ isUpdateAvailable: true });
    await task;
    expect(fakeAutoUpdater.downloadUpdate).not.toHaveBeenCalled();
    expect(handlers.onError).not.toHaveBeenCalled();
    if (action === "pause") await driver.resumeDownload();
    else await driver.downloadUpdate();
    expect(fakeAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  it("serializes immediate resume behind cancellation cleanup and drops late old events", async () => {
    const driver = createElectronUpdaterDriver(officialSource);
    const handlers = events();
    driver.subscribe(handlers);
    driver.configure({ autoDownload: false });
    const cleanup = deferred();
    let token!: CancellationToken;
    fakeAutoUpdater.downloadUpdate.mockImplementationOnce((input: CancellationToken) => {
      token = input;
      return input.createPromise(() => undefined).catch(async (error) => {
        await cleanup.promise;
        fakeAutoUpdater.emit("error", new Error("late aborted request"));
        fakeAutoUpdater.emit("download-progress", progress);
        fakeAutoUpdater.emit("update-downloaded", release);
        throw error;
      });
    });
    const old = driver.downloadUpdate();
    await Promise.resolve();
    await driver.pauseDownload();
    const resumed = driver.resumeDownload();
    await Promise.resolve();
    expect(token.cancelled).toBe(true);
    expect(fakeAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
    fakeAutoUpdater.downloadUpdate.mockImplementationOnce(async () => {
      fakeAutoUpdater.emit("update-downloaded", release);
    });
    cleanup.resolve();
    await Promise.all([old, resumed]);
    expect(fakeAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(2);
    expect(handlers.onError).not.toHaveBeenCalled();
    expect(handlers.onProgress).not.toHaveBeenCalled();
    expect(handlers.onDownloaded).toHaveBeenCalledTimes(1);
  });

  it("queues a manual download requested while the availability check is still resolving", async () => {
    const driver = createElectronUpdaterDriver(officialSource);
    driver.subscribe(events());
    driver.configure({ autoDownload: false });
    const check = deferred<{ isUpdateAvailable: boolean }>();
    fakeAutoUpdater.checkForUpdates.mockImplementation(() => {
      fakeAutoUpdater.emit("update-available", release);
      return check.promise;
    });
    const checking = driver.checkForUpdates();
    await Promise.resolve();
    const downloading = driver.downloadUpdate();
    expect(fakeAutoUpdater.downloadUpdate).not.toHaveBeenCalled();
    check.resolve({ isUpdateAvailable: true });
    await Promise.all([checking, downloading]);
    expect(fakeAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  it("can stop a queued resume without starting another transfer, then download again", async () => {
    const driver = createElectronUpdaterDriver(officialSource);
    const handlers = events();
    driver.subscribe(handlers);
    const cleanup = deferred();
    fakeAutoUpdater.downloadUpdate.mockImplementationOnce((token: CancellationToken) => token.createPromise(() => undefined).catch(async () => {
      await cleanup.promise;
      throw new CancellationError();
    }));
    const old = driver.downloadUpdate();
    await Promise.resolve();
    await driver.pauseDownload();
    const queued = driver.resumeDownload();
    await driver.cancelDownload();
    cleanup.resolve();
    await Promise.all([old, queued]);
    expect(fakeAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
    await driver.downloadUpdate();
    expect(fakeAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(2);
    expect(handlers.onError).not.toHaveBeenCalled();
  });

  it("aborts on unsubscribe and keeps genuine download errors visible", async () => {
    const driver = createElectronUpdaterDriver(officialSource);
    const handlers = events();
    const off = driver.subscribe(handlers);
    fakeAutoUpdater.downloadUpdate.mockImplementationOnce(async () => {
      const error = new Error("ERR_CHECKSUM_MISMATCH");
      fakeAutoUpdater.emit("error", error);
      throw error;
    });
    await expect(driver.downloadUpdate()).rejects.toThrow("ERR_CHECKSUM_MISMATCH");
    expect(handlers.onError).toHaveBeenCalledWith("ERR_CHECKSUM_MISMATCH");
    let token!: CancellationToken;
    fakeAutoUpdater.downloadUpdate.mockImplementationOnce((input: CancellationToken) => {
      token = input;
      return input.createPromise(() => undefined);
    });
    const task = driver.downloadUpdate();
    await Promise.resolve();
    off();
    expect(token.cancelled).toBe(true);
    await task;
    expect(fakeAutoUpdater.removeListener).toHaveBeenCalledWith("download-progress", expect.any(Function));
  });

  it("still reports asynchronous native installer failures after a successful download", async () => {
    const driver = createElectronUpdaterDriver(officialSource);
    const handlers = events();
    driver.subscribe(handlers);
    await driver.downloadUpdate();
    driver.quitAndInstall();
    fakeAutoUpdater.emit("error", new Error("Squirrel signature validation failed"));
    expect(handlers.onError).toHaveBeenCalledWith("Squirrel signature validation failed");
  });

  it.each([true, false])("controls native install and relaunch with restart=%s", (restart) => {
    const driver = createElectronUpdaterDriver(officialSource);
    driver.quitAndInstall({ restart });
    expect(fakeAutoUpdater.autoInstallOnAppQuit).toBe(false);
    expect(fakeAutoUpdater.autoRunAppAfterInstall).toBe(restart);
    expect(fakeAutoUpdater.quitAndInstall).toHaveBeenCalledExactlyOnceWith(!restart, restart);
  });

  it("retries checkForUpdates once on transient ERR_CONNECTION_CLOSED without flashing an error", async () => {
    const driver = createElectronUpdaterDriver(officialSource, { checkRetryDelayMs: 0 });
    const handlers = events();
    driver.subscribe(handlers);
    driver.configure({ autoDownload: false });
    const closed = new Error("net::ERR_CONNECTION_CLOSED");
    fakeAutoUpdater.checkForUpdates
      .mockImplementationOnce(async () => {
        fakeAutoUpdater.emit("error", closed, `${closed.message}\n    at SimpleURLLoaderWrapper.<anonymous> (node:electron/js2c/browser_init:1:1)`);
        throw closed;
      })
      .mockImplementationOnce(async () => {
        fakeAutoUpdater.emit("update-available", release);
        return { isUpdateAvailable: true, updateInfo: release };
      });

    await driver.checkForUpdates();
    expect(fakeAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(handlers.onError).not.toHaveBeenCalled();
    expect(handlers.onAvailable).toHaveBeenCalledWith(expect.objectContaining({ version: release.version }));
  });

  it("reports clean error.message instead of raw Electron stack when retry also fails", async () => {
    const driver = createElectronUpdaterDriver(officialSource, { checkRetryDelayMs: 0 });
    const handlers = events();
    driver.subscribe(handlers);
    driver.configure({ autoDownload: false });
    const closed = new Error("net::ERR_CONNECTION_CLOSED");
    const stackMessage = "Error: net::ERR_CONNECTION_CLOSED at SimpleURLLoaderWrapper.<anonymous> (node:electron/js2c/browser_init:1:138163)";
    fakeAutoUpdater.checkForUpdates.mockImplementation(async () => {
      fakeAutoUpdater.emit("error", closed, stackMessage);
      throw closed;
    });

    await expect(driver.checkForUpdates()).rejects.toThrow("net::ERR_CONNECTION_CLOSED");
    expect(fakeAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(handlers.onError).toHaveBeenCalledExactlyOnceWith("net::ERR_CONNECTION_CLOSED");
  });
});

describe("simulated updater controls", () => {
  it("reports a deferred release without starting the simulated transfer", async () => {
    vi.useFakeTimers();
    const driver = createSimulatedUpdaterDriver("0.11.1", releasesUrl);
    const handlers = events();
    driver.subscribe(handlers);
    const shouldAutoDownload = vi.fn(() => false);
    const task = driver.checkForUpdates({ shouldAutoDownload });
    await vi.advanceTimersByTimeAsync(3_000);
    await task;
    expect(shouldAutoDownload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ version: "0.11.2" }));
    expect(handlers.onProgress).not.toHaveBeenCalled();
    expect(handlers.onDownloaded).not.toHaveBeenCalled();
  });

  it("settles interrupted automatic downloads, freezes progress and restarts successfully", async () => {
    vi.useFakeTimers();
    const driver = createSimulatedUpdaterDriver("0.11.1", releasesUrl);
    const handlers = events();
    driver.subscribe(handlers);
    const checking = driver.checkForUpdates();
    await vi.advanceTimersByTimeAsync(700);
    expect(handlers.onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ percent: 25 }));
    await driver.pauseDownload();
    await checking;
    await vi.advanceTimersByTimeAsync(2000);
    expect(handlers.onProgress).toHaveBeenCalledTimes(1);
    expect(handlers.onDownloaded).not.toHaveBeenCalled();
    const resumed = driver.resumeDownload();
    await vi.advanceTimersByTimeAsync(300);
    expect(handlers.onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ percent: 25 }));
    await driver.cancelDownload();
    await resumed;
    await vi.advanceTimersByTimeAsync(2000);
    expect(handlers.onDownloaded).not.toHaveBeenCalled();
    const fresh = driver.downloadUpdate();
    await vi.advanceTimersByTimeAsync(1200);
    await fresh;
    expect(handlers.onDownloaded).toHaveBeenCalledWith(expect.objectContaining({ version: "0.11.2" }));
    expect(handlers.onError).not.toHaveBeenCalled();
  });

  it("does not download if interrupted synchronously by update-available", async () => {
    vi.useFakeTimers();
    const driver = createSimulatedUpdaterDriver("0.11.1", releasesUrl);
    const handlers = events();
    vi.mocked(handlers.onAvailable).mockImplementation(() => { void driver.pauseDownload(); });
    const off = driver.subscribe(handlers);
    const check = driver.checkForUpdates();
    await vi.advanceTimersByTimeAsync(3000);
    await check;
    expect(handlers.onProgress).not.toHaveBeenCalled();
    const resumed = driver.resumeDownload();
    off();
    await resumed;
    expect(handlers.onDownloaded).not.toHaveBeenCalled();
  });
});

describe("cancellable Electron file pipeline", () => {
  const directories: string[] = [];
  type TestRequest = EventEmitter & { headers: Record<string, unknown>; abort(): void; end(): void; aborted: boolean };
  type TestResponse = PassThrough & { statusCode: number; statusMessage: string; headers: Record<string, string>; writeHead(status: number, headers: Record<string, string | number>): void };
  const routes = new Map<number, (req: TestRequest, res: TestResponse) => void>();
  const createdRequests: TestRequest[] = [];
  async function serve(handler: (req: TestRequest, res: TestResponse) => void): Promise<URL> {
    const port = 1000 + routes.size;
    routes.set(port, handler);
    return new URL(`http://127.0.0.1:${port}/update.zip`);
  }
  function destination() {
    const dir = mkdtempSync(join(tmpdir(), "moshi-update-transfer-"));
    directories.push(dir);
    return join(dir, "update.zip");
  }
  function executor(onData?: () => void) {
    const result = new CancellableElectronHttpExecutor();
    // Replace only Electron's net transport (no listening sockets required).
    // The response/file streams, digest, progress, inherited redirect handling
    // and cancellation code are real. Aborting destroys the producer stream.
    result.createRequest = (options, callback) => {
      const req = new EventEmitter() as TestRequest;
      req.aborted = false;
      req.headers = Object.fromEntries(Object.entries(options.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
      const response = new PassThrough() as TestResponse;
      response.statusCode = 200;
      response.statusMessage = "OK";
      response.headers = {};
      response.writeHead = (status, headers) => {
        response.statusCode = status;
        response.headers = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), String(value)]));
      };
      let sent = false;
      const send = () => {
        if (sent || req.aborted) return;
        sent = true;
        if (response.statusCode === 302) req.emit("redirect", 302, "GET", response.headers.location);
        else {
          if (onData) response.once("data", onData);
          callback(response);
        }
      };
      const originalWrite = response.write.bind(response);
      response.write = ((...args: Parameters<typeof response.write>) => { send(); return originalWrite(...args); }) as typeof response.write;
      const originalEnd = response.end.bind(response);
      response.end = ((...args: Parameters<typeof response.end>) => { send(); return originalEnd(...args); }) as typeof response.end;
      req.abort = vi.fn(() => { req.aborted = true; response.destroy(); req.emit("close"); });
      req.end = () => queueMicrotask(() => { if (!req.aborted) routes.get(Number(options.port))!(req, response); });
      response.once("close", () => req.emit("close"));
      createdRequests.push(req);
      return req as unknown as Electron.ClientRequest;
    };
    return result;
  }
  afterEach(() => {
    for (const req of createdRequests.splice(0)) req.abort();
    routes.clear();
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it.each(["base64", "hex"] as const)("verifies the complete SHA512 %s digest and reports progress", async (encoding) => {
    const payload = Buffer.from("verified update zip contents".repeat(1000));
    const url = await serve((_req, res) => { res.writeHead(200, { "content-length": payload.length }); res.end(payload); });
    const file = destination();
    const onProgress = vi.fn();
    await executor().download(url, file, {
      cancellationToken: new CancellationToken(),
      sha512: createHash("sha512").update(payload).digest(encoding),
      onProgress,
    });
    expect(readFileSync(file).equals(payload)).toBe(true);
    expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ percent: 100, transferred: payload.length }));
  });

  it("rejects a corrupted complete file", async () => {
    const url = await serve((_req, res) => res.end("corrupted"));
    await expect(executor().download(url, destination(), {
      cancellationToken: new CancellationToken(),
      sha512: createHash("sha512").update("expected").digest("base64"),
    })).rejects.toMatchObject({ code: "ERR_CHECKSUM_MISMATCH" });
  });

  it("aborts while waiting for response headers and rejects without hanging", async () => {
    const received = deferred();
    const closed = deferred();
    const url = await serve((req) => { req.once("close", () => closed.resolve()); received.resolve(); });
    const token = new CancellationToken();
    const downloading = executor().download(url, destination(), { cancellationToken: token });
    const rejected = expect(downloading).rejects.toBeInstanceOf(CancellationError);
    await received.promise;
    token.cancel();
    await rejected;
    await closed.promise;
    expect(createdRequests.at(-1)?.abort).toHaveBeenCalled();
  });

  it("immediately closes a partial transfer and re-downloads a verified file without leftover writes", async () => {
    const payload = Buffer.alloc(1024 * 1024, 7);
    const firstData = deferred();
    const closed = deferred();
    let partial = true;
    const url = await serve((_req, res) => {
      res.writeHead(200, { "content-length": payload.length });
      if (partial) {
        res.write(payload.subarray(0, 4096));
        const interval = setInterval(() => res.write(payload.subarray(0, 4096)), 10);
        res.once("close", () => { clearInterval(interval); closed.resolve(); });
      } else res.end(payload);
    });
    const file = destination();
    const token = new CancellationToken();
    const transport = executor(() => firstData.resolve());
    const options = { cancellationToken: token, sha512: createHash("sha512").update(payload).digest("base64"), onProgress: vi.fn() };
    const downloading = transport.download(url, file, options);
    const rejected = expect(downloading).rejects.toBeInstanceOf(CancellationError);
    await firstData.promise;
    token.cancel();
    await rejected;
    await closed.promise;
    expect(createdRequests.at(-1)?.aborted).toBe(true);
    expect(options.onProgress).not.toHaveBeenCalled();
    partial = false;
    await transport.download(url, file, { ...options, cancellationToken: new CancellationToken() });
    expect(readFileSync(file).equals(payload)).toBe(true);
    expect(options.onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ percent: 100 }));
  });

  it("preserves redirect handling, strips cross-origin credentials and can cancel after redirect", async () => {
    const received = deferred();
    const closed = deferred();
    let headers: Record<string, unknown> | undefined;
    const target = await serve((req) => {
      headers = req.headers;
      req.once("close", () => closed.resolve());
      received.resolve();
    });
    const redirect = await serve((_req, res) => { res.writeHead(302, { location: target.href }); res.end(); });
    const token = new CancellationToken();
    const downloading = executor().download(redirect, destination(), { cancellationToken: token, headers: { Authorization: "Bearer test", "X-Public": "keep" } });
    const rejected = expect(downloading).rejects.toBeInstanceOf(CancellationError);
    await received.promise;
    expect(headers?.authorization).toBeUndefined();
    expect(headers?.["x-public"]).toBe("keep");
    token.cancel();
    await rejected;
    await closed.promise;
    expect(createdRequests).toHaveLength(2);
    expect(createdRequests.every((req) => req.aborted)).toBe(true);
  });

  it("still aborts Electron requests that emit close immediately on end() before response finishes", async () => {
    const received = deferred();
    const url = await serve((req, res) => {
      req.emit("close");
      res.writeHead(200, { "content-length": 1024 * 1024 });
      res.write(Buffer.alloc(4096, 1));
      received.resolve();
    });
    const token = new CancellationToken();
    const downloading = executor().download(url, destination(), { cancellationToken: token });
    const rejected = expect(downloading).rejects.toBeInstanceOf(CancellationError);
    await received.promise;
    token.cancel();
    await rejected;
    expect(createdRequests.at(-1)?.abort).toHaveBeenCalled();
    expect(createdRequests.at(-1)?.aborted).toBe(true);
  });
});
