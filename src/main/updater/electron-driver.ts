import electronUpdater from "electron-updater";
import { CancellationToken, type ProgressInfo, type UpdateInfo } from "builder-util-runtime";
import type { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";
import type { AuthInfo, Session } from "electron";
import type { NetworkProxySettings } from "../../shared/network/network-proxy";
import type { UpdateReleaseInfo } from "../../shared/updater-contracts";
import { baseLoginEnvironment } from "../login-environment";
import { getElectronProxyCredentialsForChallenge } from "../network/electron-proxy-credentials";
import { installElectronProxyRequestGuard } from "../network/electron-proxy-request-guard";
import { applyElectronProxySettings } from "../network/proxy-settings";
import { githubReleasesUrl, resolveProductIdentity, type ProductIdentity } from "../runtime-profile";
import {
  isTransientUpdaterNetworkError,
  normalizeReleaseNotes,
  updaterDiagnostic,
  type UpdaterDriver,
  type UpdaterDriverEvents,
} from "./UpdateService";
import { CancellableElectronHttpExecutor } from "./cancellable-http-executor";

let activeUpdater: typeof electronUpdater.autoUpdater | undefined;

let guardedUpdaterSession: Session | null = null;
let updaterLoginAttached = false;
let lastChallengeKey = "";
let lastChallengeAt = 0;

/** Returns the electron-updater network session if initialized (for proxy login handling). */
export function getElectronUpdaterProxySession(): Session | null {
  return activeUpdater?.netSession ?? null;
}

function ensureUpdaterSessionGuard(netSession: Session): void {
  if (guardedUpdaterSession !== netSession) {
    installElectronProxyRequestGuard(netSession);
    guardedUpdaterSession = netSession;
  }
}

function ensureUpdaterProxyLoginListener(autoUpdater: typeof electronUpdater.autoUpdater): void {
  if (updaterLoginAttached) return;
  updaterLoginAttached = true;
  autoUpdater.on("login", (authInfo: AuthInfo, callback: (username: string, password: string) => void) => {
    const cancel = callback as unknown as (username?: string, password?: string) => void;
    const netSession = autoUpdater.netSession;
    if (!authInfo.isProxy || !netSession) {
      cancel();
      return;
    }
    const credentials = getElectronProxyCredentialsForChallenge(netSession, authInfo);
    if (!credentials) {
      cancel();
      return;
    }
    // Guard against infinite 407 loops when the proxy rejects configured credentials.
    const key = `${authInfo.host}:${authInfo.port}:${credentials.username}:${credentials.password}`;
    const now = Date.now();
    if (key === lastChallengeKey && now - lastChallengeAt < 5_000) {
      lastChallengeKey = "";
      cancel();
      return;
    }
    lastChallengeKey = key;
    lastChallengeAt = now;
    callback(credentials.username, credentials.password);
  });
}

function toReleaseInfo(info: UpdateInfo, releasesUrl: string, tagPrefix: string): UpdateReleaseInfo {
  const version = info.version;
  const tag = tagPrefix + version.replace(/^v/u, "");
  return {
    version,
    ...(info.releaseName ? { releaseName: info.releaseName } : {}),
    ...(info.releaseDate ? { releaseDate: info.releaseDate } : {}),
    ...(normalizeReleaseNotes(info.releaseNotes) ? { releaseNotes: normalizeReleaseNotes(info.releaseNotes) } : {}),
    releaseUrl: `${releasesUrl}/tag/${encodeURIComponent(tag)}`,
  };
}

function updaterLogArgs(args: readonly unknown[]): unknown[] {
  return args.map((arg) => {
    if (arg instanceof Error) return updaterDiagnostic(arg.stack ?? arg.message);
    return typeof arg === "string" ? updaterDiagnostic(arg) : arg;
  });
}

const disabledUpdater: UpdaterDriver = {
  releasesUrl: null,
  configure() {},
  async setProxy() {},
  subscribe: () => () => undefined,
  async checkForUpdates() {},
  async downloadUpdate() {},
  async pauseDownload() {},
  async resumeDownload() {},
  async cancelDownload() {},
  quitAndInstall() {},
};

export function createElectronUpdaterDriver(
  identity: Pick<ProductIdentity, "updateRepository"> = resolveProductIdentity(),
  driverOptions?: { checkRetryDelayMs?: number },
): UpdaterDriver {
  const repository = identity.updateRepository;
  if (!repository) return disabledUpdater;
  const releasesUrl = githubReleasesUrl(repository);
  const tagPrefix = repository.tagNamePrefix ?? (repository.vPrefixedTagName === false ? "" : "v");
  const { autoUpdater } = electronUpdater;
  activeUpdater = autoUpdater;
  // httpExecutor is a runtime field stripped from AppUpdater's public .d.ts.
  // Install before provider creation so metadata and assets share the same
  // Electron session, proxy and authentication behavior.
  (autoUpdater as unknown as { httpExecutor: ElectronHttpExecutor }).httpExecutor =
    new CancellableElectronHttpExecutor((info, callback) => autoUpdater.emit("login", info, callback));
  // Own download authorization and the cancellation token before starting any transfer.
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.autoRunAppAfterInstall = true;
  autoUpdater.logger = {
    info: (...args: unknown[]) => console.info("[updater]", ...updaterLogArgs(args)),
    warn: (...args: unknown[]) => console.warn("[updater]", ...updaterLogArgs(args)),
    error: (...args: unknown[]) => console.error("[updater]", ...updaterLogArgs(args)),
  };

  ensureUpdaterProxyLoginListener(autoUpdater);
  let autoDownload = true;
  let intent: "idle" | "running" | "paused" | "cancelled" = "idle";
  let generation = 0;
  let activeGeneration = 0;
  let operationKind: "check" | "download" = "check";
  let token: CancellationToken | undefined;
  let installing = false;
  let suppressTransientCheckError = false;
  const checkRetryDelayMs = driverOptions?.checkRetryDelayMs ?? 400;
  let tail: Promise<void> = Promise.resolve();
  const isCurrent = (): boolean => intent === "running" && activeGeneration === generation;

  // Serialize restarts behind AppUpdater.downloadPromise's finally/cache cleanup.
  // Native events have no attempt IDs, so never accept an old attempt's events
  // while a newer attempt is queued and waiting for that cleanup.
  const enqueue = (kind: "check" | "download", operation: () => Promise<void>): Promise<void> => {
    const id = ++generation;
    operationKind = kind;
    installing = false;
    intent = "running";
    const task = tail.then(async () => {
      if (id !== generation) return;
      activeGeneration = id;
      try {
        await operation();
      } catch (error) {
        if (isCurrent()) throw error;
      } finally {
        if (isCurrent()) intent = "idle";
      }
    });
    tail = task.catch(() => undefined);
    return task;
  };
  const download = async (): Promise<void> => {
    if (!isCurrent()) return;
    const downloadToken = new CancellationToken();
    token = downloadToken;
    try {
      await autoUpdater.downloadUpdate(downloadToken);
    } finally {
      if (token === downloadToken) token = undefined;
    }
  };
  const interrupt = (next: "paused" | "cancelled"): void => {
    intent = next;
    ++generation;
    token?.cancel();
  };
  const applyChannelConfig = (): void => {
    autoUpdater.allowPrerelease = false;
    // Always pass a non-empty string: electron-updater's channel setter throws
    // if assigned null after a channel has been set. PrivateGitHubProvider
    // ignores autoUpdater.channel and always reads latest-mac.yml.
    autoUpdater.channel = "latest";
    // Reset after setting channel because electron-updater's channel setter
    // toggles allowDowngrade = true.
    autoUpdater.allowDowngrade = false;
  };
  let feedToken: string | undefined;
  const applyFeed = (token: string | undefined): void => {
    autoUpdater.setFeedURL({
      provider: "github",
      vPrefixedTagName: true,
      ...repository,
      private: Boolean(token) || repository.private === true,
      ...(token ? { token } : {}),
    });
    feedToken = token;
  };
  applyFeed(undefined);

  return {
    releasesUrl,
    configure(options: { autoDownload: boolean }) {
      autoDownload = options.autoDownload;
      // DifferentialDownloader lacks reliable request cancellation. Full-file
      // restarts preserve the upstream SHA512/cache/Squirrel.Mac path.
      autoUpdater.disableDifferentialDownload = true;
      applyChannelConfig();
    },

    setPrivateToken(token: string | undefined) {
      const normalized = token?.trim() || undefined;
      if (feedToken === normalized) return;
      applyFeed(normalized);
      applyChannelConfig();
    },

    async setProxy(proxy: string | NetworkProxySettings | undefined) {
      const netSession = autoUpdater.netSession;
      if (!netSession) return;
      ensureUpdaterSessionGuard(netSession);
      ensureUpdaterProxyLoginListener(autoUpdater);
      const settings: NetworkProxySettings =
        typeof proxy === "string" ? { httpProxyUrl: proxy } : (proxy ?? {});
      await applyElectronProxySettings(settings, {
        proxySession: netSession,
        env: () => baseLoginEnvironment().catch(() => process.env),
      });
    },

    subscribe(events: UpdaterDriverEvents) {
      const onChecking = (): void => { if (isCurrent()) events.onChecking(); };
      const onAvailable = (info: UpdateInfo): void => { if (isCurrent()) events.onAvailable(toReleaseInfo(info, releasesUrl, tagPrefix)); };
      const onNotAvailable = (): void => { if (isCurrent()) events.onNotAvailable(); };
      const onProgress = (progress: ProgressInfo): void => {
        if (!isCurrent() || !token || token.cancelled) return;
        events.onProgress({
          percent: progress.percent,
          bytesPerSecond: progress.bytesPerSecond,
          transferred: progress.transferred,
          total: progress.total,
        });
      };
      const onDownloaded = (info: UpdateInfo): void => {
        if (isCurrent() && token && !token.cancelled) events.onDownloaded(toReleaseInfo(info, releasesUrl, tagPrefix));
      };
      const onError = (error: Error, message?: string): void => {
        if (!isCurrent() && !installing) return;
        const primary = error?.message?.trim() || message?.trim() || String(error);
        if (suppressTransientCheckError && operationKind === "check" && isTransientUpdaterNetworkError(primary)) {
          return;
        }
        events.onError(primary);
      };

      autoUpdater.on("checking-for-update", onChecking);
      autoUpdater.on("update-available", onAvailable);
      autoUpdater.on("update-not-available", onNotAvailable);
      autoUpdater.on("download-progress", onProgress);
      autoUpdater.on("update-downloaded", onDownloaded);
      autoUpdater.on("error", onError);

      return () => {
        interrupt("cancelled");
        autoUpdater.removeListener("checking-for-update", onChecking);
        autoUpdater.removeListener("update-available", onAvailable);
        autoUpdater.removeListener("update-not-available", onNotAvailable);
        autoUpdater.removeListener("download-progress", onProgress);
        autoUpdater.removeListener("update-downloaded", onDownloaded);
        autoUpdater.removeListener("error", onError);
      };
    },

    async checkForUpdates(options) {
      if (intent === "paused") return;
      if (intent === "running" && operationKind === "download") return;
      await enqueue("check", async () => {
        let result;
        suppressTransientCheckError = true;
        try {
          result = await autoUpdater.checkForUpdates();
        } catch (error) {
          suppressTransientCheckError = false;
          if (!isCurrent() || !isTransientUpdaterNetworkError(error)) throw error;
          if (checkRetryDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, checkRetryDelayMs));
          }
          if (!isCurrent()) return;
          result = await autoUpdater.checkForUpdates();
        } finally {
          suppressTransientCheckError = false;
        }
        if (!isCurrent() || !result?.isUpdateAvailable) return;
        const allowed = options?.shouldAutoDownload?.(toReleaseInfo(result.updateInfo, releasesUrl, tagPrefix)) ?? true;
        if (autoDownload && allowed) await download();
      });
    },

    async downloadUpdate() {
      if (intent === "running" && (operationKind === "download" || token)) return tail;
      await enqueue("download", download);
    },

    async pauseDownload() {
      if (intent !== "paused") interrupt("paused");
    },

    async resumeDownload() {
      if (intent !== "paused") return;
      // There is no supported Range resume. Re-download from byte zero using a
      // fresh token after the cancelled promise and file pipeline have settled.
      await enqueue("download", download);
    },

    async cancelDownload() {
      if (intent === "running" || intent === "paused") interrupt("cancelled");
    },

    quitAndInstall({ restart = true } = {}) {
      installing = true;
      // MacUpdater ignores the arguments and uses the property to decide whether to relaunch.
      autoUpdater.autoRunAppAfterInstall = restart;
      autoUpdater.quitAndInstall(!restart, restart);
    },
  };
}

/**
 * Local simulation driver activated via MOSHI_UPDATER_SIMULATE=1 for testing
 * the full UI flow (checking -> downloading -> downloaded -> restart dialog)
 * in dev mode without signing or hitting GitHub.
 */
function nextStableVersion(currentVersion: string): string {
  const base = currentVersion.replace(/^v/u, "").replace(/-.*$/u, "");
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(base);
  if (match) {
    return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
  }
  return `${base}.1`;
}

export function createSimulatedUpdaterDriver(currentVersion: string, releasesUrl: string): UpdaterDriver {
  let handlers: UpdaterDriverEvents | undefined;
  let autoDownload = true;
  let timer: ReturnType<typeof setInterval> | undefined;
  let generation = 0;
  let paused = false;
  let downloadPromise: Promise<void> | undefined;
  let settleDownload: (() => void) | undefined;
  const stop = (): void => {
    ++generation;
    if (timer) clearInterval(timer);
    timer = undefined;
    settleDownload?.();
    settleDownload = undefined;
    downloadPromise = undefined;
  };

  const version = nextStableVersion(currentVersion);
  const release: UpdateReleaseInfo = {
    version,
    releaseName: `ELO v${version}`,
    releaseDate: new Date().toISOString(),
    releaseNotes: "- 自动更新模拟版本（MOSHI_UPDATER_SIMULATE=1）\n- 验证后台下载、暂停、停止与重启前确认流程",
    releaseUrl: `${releasesUrl}/tag/v${version}`,
  };

  const runDownload = (): Promise<void> => {
    if (downloadPromise) return downloadPromise;
    paused = false;
    downloadPromise = new Promise((resolve) => {
      settleDownload = resolve;
      const id = ++generation;
      const total = 48 * 1024 * 1024;
      const stepPercent = Math.max(1, Math.min(100, Number(process.env.MOSHI_UPDATER_SIMULATE_STEP_PERCENT) || 25));
      const stepMs = Math.max(50, Number(process.env.MOSHI_UPDATER_SIMULATE_STEP_MS) || 300);
      const bytesPerSecond = Math.round(((total * stepPercent) / 100) / (stepMs / 1000));
      let percent = 0;
      timer = setInterval(() => {
        if (id !== generation) return;
        percent = Math.min(100, percent + stepPercent);
        handlers?.onProgress({
          percent,
          bytesPerSecond,
          transferred: Math.round((total * percent) / 100),
          total,
        });
        if (id !== generation) return;
        if (percent >= 100) {
          stop();
          handlers?.onDownloaded(release);
          resolve();
        }
      }, stepMs);
    });
    return downloadPromise;
  };

  return {
    releasesUrl,
    configure(options) {
      autoDownload = options.autoDownload;
    },
    async setProxy() {
      // No-op in simulation mode.
    },
    subscribe(events) {
      handlers = events;
      return () => {
        stop();
        handlers = undefined;
      };
    },
    async checkForUpdates(options) {
      if (paused || downloadPromise) return;
      const id = ++generation;
      handlers?.onChecking();
      await new Promise((resolve) => setTimeout(resolve, 400));
      if (id !== generation || !handlers) return;
      handlers.onAvailable(release);
      if (id !== generation) return;
      const allowed = options?.shouldAutoDownload?.(release) ?? true;
      if (autoDownload && allowed && id === generation) {
        await runDownload();
      }
    },
    async downloadUpdate() {
      await runDownload();
    },
    async pauseDownload() {
      paused = true;
      stop();
    },
    async resumeDownload() {
      if (paused) await runDownload();
    },
    async cancelDownload() {
      paused = false;
      stop();
    },
    quitAndInstall({ restart = true } = {}) {
      console.info("[updater:simulate] quitAndInstall() invoked", { restart });
    },
  };
}
