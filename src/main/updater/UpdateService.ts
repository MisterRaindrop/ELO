import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { NetworkProxySettings } from "../../shared/network/network-proxy";
import { redactSecrets } from "../../shared/secret-policy";
import { githubReleasesUrl, OFFICIAL_UPDATE_REPOSITORY } from "../runtime-profile";
import {
  defaultUpdateChannelForVersion,
  isUpdateChannel,
  isUpdateDelayDays,
  type InstallUpdateInput,
  type InstallUpdateResult,
  type SetUpdatePreferencesInput,
  type UpdatePreferences,
  type UpdateProgress,
  type UpdateReleaseInfo,
  type UpdateState,
} from "../../shared/updater-contracts";

export const DEFAULT_RELEASES_URL = githubReleasesUrl(OFFICIAL_UPDATE_REPOSITORY);
const DEFAULT_INITIAL_DELAY_MS = 25_000;
const DEFAULT_POLL_INTERVAL_MS = 4 * 60 * 60 * 1000;
const DEFAULT_FOCUS_COOLDOWN_MS = 60 * 60 * 1000;
const FIRST_AUTO_CHECK_RETRY_MS = 30 * 60 * 1000;
const DEFAULT_INSTALL_ON_QUIT_HANDOFF_TIMEOUT_MS = 10_000;
const DAY_MS = 86_400_000;

export interface UpdaterDriverEvents {
  onChecking: () => void;
  onAvailable: (release: UpdateReleaseInfo) => void;
  onNotAvailable: () => void;
  onProgress: (progress: UpdateProgress) => void;
  onDownloaded: (release: UpdateReleaseInfo) => void;
  onError: (message: string) => void;
}

export interface UpdaterCheckOptions {
  shouldAutoDownload?: (release: UpdateReleaseInfo) => boolean;
}

export interface UpdaterDriver {
  /** The configured release page, or null when this build has no update feed. */
  readonly releasesUrl?: string | null;
  configure(options: { autoDownload: boolean }): void;
  setProxy(proxy: string | NetworkProxySettings | undefined): Promise<void>;
  setPrivateToken?(token: string | undefined): void;
  subscribe(events: UpdaterDriverEvents): () => void;
  checkForUpdates(options?: UpdaterCheckOptions): Promise<void>;
  downloadUpdate(): Promise<void>;
  pauseDownload(): Promise<void>;
  resumeDownload(): Promise<void>;
  cancelDownload(): Promise<void>;
  quitAndInstall(options?: { restart?: boolean }): void;
}

export interface PrivateTokenStore {
  get(): Promise<string | null>;
  set(token: string): Promise<void>;
  clear(): Promise<void>;
}

export interface ActiveWorkSummary {
  activeExecutions: number;
  activeReasons: string[];
}

export interface UpdateServiceOptions {
  currentVersion: string;
  dataDirectory: string;
  isPackaged: boolean;
  development: boolean;
  platform: NodeJS.Platform;
  exePath: string;
  driver: UpdaterDriver;
  releasesUrl?: string;
  simulate?: boolean;
  initialDelayMs?: number;
  pollIntervalMs?: number;
  focusCheckCooldownMs?: number;
  now?: () => number;
  isWritablePath?: (targetPath: string) => boolean;
  inspectActiveWork?: () => ActiveWorkSummary;
  prepareForQuit?: () => Promise<void>;
  /** Called if a scheduled install-on-quit fails asynchronously or fails to exit after handoff. */
  onInstallOnQuitFallback?: (reason: string) => void;
  /** Maximum wait after quitAndInstall before reporting a failed app handoff. */
  installOnQuitHandoffTimeoutMs?: number;
  privateTokenStore?: PrivateTokenStore;
}

function defaultIsWritablePath(targetPath: string): boolean {
  try {
    accessSync(targetPath, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Detects macOS installation locations where Squirrel.Mac cannot replace the
 * running bundle in place (App Translocation or a mounted read-only DMG).
 */
export function detectUnsupportedInstallReason(
  platform: NodeJS.Platform,
  exePath: string,
  isWritablePath: (targetPath: string) => boolean = defaultIsWritablePath,
): string | undefined {
  if (platform !== "darwin") return undefined;
  const normalized = exePath.replace(/\\/gu, "/");
  if (normalized.includes("/AppTranslocation/")) {
    return "请先将 ELO 移至“应用程序”文件夹后重新打开，再启用自动更新。";
  }
  const appIndex = normalized.indexOf(".app/");
  if (appIndex > 0) {
    const bundlePath = normalized.slice(0, appIndex + 4);
    const parentDir = dirname(bundlePath);
    if (bundlePath.startsWith("/Volumes/") && !isWritablePath(parentDir)) {
      return "当前正从只读磁盘映像运行，请将 ELO 拖入“应用程序”文件夹后重启以启用自动更新。";
    }
    if (!isWritablePath(bundlePath) || !isWritablePath(parentDir)) {
      return "当前应用目录没有写入权限，请将 ELO 安装到“应用程序”文件夹以启用自动更新。";
    }
  }
  return undefined;
}

export function normalizeReleaseNotes(notes: unknown): string | undefined {
  if (typeof notes === "string") {
    const cleaned = notes
      .replace(/<[^>]+>/gu, " ")
      .replace(/[ \t]+/gu, " ")
      .replace(/\n{3,}/gu, "\n\n")
      .trim();
    return cleaned ? cleaned.slice(0, 2_000) : undefined;
  }
  if (Array.isArray(notes)) {
    const parts = notes
      .map((entry) => {
        if (!entry || typeof entry !== "object") return "";
        const item = entry as { version?: unknown; note?: unknown };
        const heading = typeof item.version === "string" ? `v${item.version.replace(/^v/u, "")}` : "";
        const body = normalizeReleaseNotes(item.note) ?? "";
        return [heading, body].filter(Boolean).join("\n");
      })
      .filter(Boolean);
    return parts.length ? parts.join("\n\n").slice(0, 2_000) : undefined;
  }
  return undefined;
}

const TRANSIENT_UPDATER_NETWORK_ERROR =
  /ERR_CONNECTION_CLOSED|ERR_CONNECTION_RESET|ERR_EMPTY_RESPONSE|ERR_HTTP2_PROTOCOL_ERROR|ERR_SOCKET_NOT_CONNECTED|ECONNRESET|EPIPE|socket hang up/iu;

export function isTransientUpdaterNetworkError(raw: unknown): boolean {
  const text = raw instanceof Error ? `${raw.message}\n${raw.stack ?? ""}` : String(raw ?? "");
  return TRANSIENT_UPDATER_NETWORK_ERROR.test(text);
}

/** Strips JS/Electron stack frames while preserving the primary diagnostic line. */
function stripStackFrames(message: string): string {
  const withoutNewlineStack = message.replace(/\r?\n\s+at\s+[\s\S]*$/u, "");
  const withoutInlineStack = withoutNewlineStack.replace(/\s+at\s+\S+\s+\([^)]*\)[\s\S]*$/u, "");
  return withoutInlineStack.replace(/^(?:Error:\s*)+/iu, "").trim();
}

/** The updater embeds HTTP response bodies, headers, and Electron stacks in both bare and wrapped errors. */
export function updaterDiagnostic(message: string): string {
  const wrappedStatus = /\bHttpError:\s*([1-5]\d{2})\b/u.exec(message)?.[1];
  if (wrappedStatus) return `HTTP ${wrappedStatus}`;
  if (/\r?\nHeaders:\s*\{/u.test(message)) {
    const status = /^\s*([1-5]\d{2})\b/u.exec(message)?.[1];
    return status ? `HTTP ${status}` : "更新服务器请求失败。";
  }
  return redactSecrets(stripStackFrames(message));
}

export function formatUpdaterError(raw: unknown): string {
  const message = raw instanceof Error ? raw.message : String(raw ?? "");
  const trimmed = updaterDiagnostic(message).trim();
  if (!trimmed) return "检查更新失败，请稍后重试。";
  if (/ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_ADDRESS_UNREACHABLE|ERR_NETWORK_CHANGED|ERR_NETWORK_ACCESS_DENIED|ENOTFOUND|EAI_AGAIN/iu.test(trimmed)) {
    return "无法连接到更新服务器，请检查网络或代理设置。";
  }
  if (/ERR_CERT_|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE/iu.test(trimmed)) {
    return "更新服务器证书校验失败，请检查系统时间或网络代理设置。";
  }
  if (/ERR_CONNECTION_CLOSED|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|ERR_CONNECTION_TIMED_OUT|ERR_CONNECTION_ABORTED|ERR_CONNECTION_FAILED|ERR_TIMED_OUT|ERR_EMPTY_RESPONSE|ERR_HTTP2_|ERR_SSL_|ERR_PROXY|ERR_TUNNEL_CONNECTION_FAILED|ERR_SOCKS_CONNECTION_FAILED|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EPIPE|socket hang up/iu.test(trimmed)) {
    return "连接更新服务器中断、超时或被代理拒绝，请检查网络与代理设置后重试。";
  }
  if (/401|403|Bad credentials/iu.test(trimmed)) {
    return "GitHub Token 无效或缺少读取私有仓库 Releases 的权限，请在设置 → 更新中重新填写。";
  }
  if (/404|Cannot find latest-mac\.yml|No published versions|Unable to find latest version/iu.test(trimmed)) {
    return "暂未找到已发布的更新包（若仓库为私有，请确认已在设置 → 更新中配置 GitHub Token）。";
  }
  if (/Code signature|did not pass validation|Squirrel/iu.test(trimmed)) {
    return "更新包签名校验未通过，已中止安装以保护应用安全。";
  }
  return trimmed.slice(0, 300);
}

function releaseTimestamp(value: unknown): number {
  return typeof value === "string" ? Date.parse(value) : NaN;
}

export class UpdateService {
  private readonly preferencesFile: string;
  private readonly releasesUrl: string;
  private readonly initialDelayMs: number;
  private readonly pollIntervalMs: number;
  private readonly focusCheckCooldownMs: number;
  private readonly now: () => number;
  private readonly inspectActiveWork: () => ActiveWorkSummary;
  private readonly prepareForQuit: () => Promise<void>;
  private readonly listeners = new Set<(state: UpdateState) => void>();

  private state: UpdateState;
  private preferences: UpdatePreferences;
  private unsubscribeDriver?: () => void;
  private autoCheckTimer?: ReturnType<typeof setTimeout>;
  private lastCheckTimestamp?: number;
  private nextAllowedAutoCheckAt = 0;
  private autoCheckFailures = 0;
  private checkingGeneration?: number;
  private proxyValue: string | NetworkProxySettings | undefined;
  private tokenLoadedPromise?: Promise<void>;
  private disposed = false;
  private operationGeneration = 0;
  private downloadInterrupted = false;
  private installingForQuit = false;
  private installOnQuitTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: UpdateServiceOptions) {
    this.preferencesFile = join(options.dataDirectory, "updater-preferences.json");
    this.releasesUrl = options.driver.releasesUrl === null
      ? ""
      : options.driver.releasesUrl ?? options.releasesUrl ?? "";
    this.initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.focusCheckCooldownMs = options.focusCheckCooldownMs ?? DEFAULT_FOCUS_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
    this.inspectActiveWork = options.inspectActiveWork ?? (() => ({ activeExecutions: 0, activeReasons: [] }));
    this.prepareForQuit = options.prepareForQuit ?? (async () => undefined);

    this.preferences = this.loadPreferences();
    const gate = this.computeGate();

    this.state = {
      phase: gate.phase,
      currentVersion: options.currentVersion,
      channel: this.preferences.channel,
      autoDownload: this.preferences.autoDownload,
      updateDelayDays: this.preferences.updateDelayDays,
      installOnQuitPending: false,
      ...(this.preferences.dismissedVersion ? { dismissedVersion: this.preferences.dismissedVersion } : {}),
      manualCheck: false,
      ...(gate.reason ? { reason: gate.reason } : {}),
      releasesUrl: this.releasesUrl,
      hasPrivateToken: false,
    };
  }

  private computeGate(): { phase: "idle" | "disabled" | "unsupported"; reason?: string } {
    if (this.options.simulate && !this.options.isPackaged) return { phase: "idle" };
    if (!this.options.isPackaged || this.options.development) {
      return { phase: "disabled", reason: "开发模式下不自动检查更新。" };
    }
    if (!this.releasesUrl) {
      return { phase: "disabled", reason: "No update repository is configured for this build." };
    }
    const unsupported = detectUnsupportedInstallReason(
      this.options.platform,
      this.options.exePath,
      this.options.isWritablePath,
    );
    if (unsupported) {
      return { phase: "unsupported", reason: unsupported };
    }
    return { phase: "idle" };
  }

  private isEnabled(): boolean {
    return this.state.phase !== "disabled" && this.state.phase !== "unsupported";
  }

  private loadPreferences(): UpdatePreferences {
    const fallback: UpdatePreferences = {
      autoDownload: true,
      channel: defaultUpdateChannelForVersion(this.options.currentVersion),
      updateDelayDays: 0,
    };
    try {
      if (!existsSync(this.preferencesFile)) return fallback;
      const parsed = JSON.parse(readFileSync(this.preferencesFile, "utf8")) as {
        autoDownload?: unknown;
        channel?: unknown;
        dismissedVersion?: unknown;
        updateDelayDays?: unknown;
        seenReleases?: unknown;
      } | null;
      if (!parsed || typeof parsed !== "object") return fallback;
      const seenReleases = parsed.seenReleases && typeof parsed.seenReleases === "object" && !Array.isArray(parsed.seenReleases)
        ? Object.fromEntries(Object.entries(parsed.seenReleases).filter(([, date]) => Number.isFinite(releaseTimestamp(date))))
        : undefined;
      const migrated: UpdatePreferences = {
        autoDownload: typeof parsed.autoDownload === "boolean" ? parsed.autoDownload : fallback.autoDownload,
        channel: isUpdateChannel(parsed.channel) ? parsed.channel : "latest",
        updateDelayDays: isUpdateDelayDays(parsed.updateDelayDays) ? parsed.updateDelayDays : fallback.updateDelayDays,
        ...(seenReleases ? { seenReleases } : {}),
        ...(typeof parsed.dismissedVersion === "string" && parsed.dismissedVersion.trim()
          ? { dismissedVersion: parsed.dismissedVersion.trim() }
          : {}),
      };
      if (parsed.channel !== undefined && !isUpdateChannel(parsed.channel)) {
        try {
          mkdirSync(dirname(this.preferencesFile), { recursive: true });
          writeFileSync(this.preferencesFile, `${JSON.stringify(migrated, null, 2)}\n`, "utf8");
        } catch (error) {
          console.error("迁移更新偏好失败", error);
        }
      }
      return migrated;
    } catch {
      return fallback;
    }
  }

  private savePreferences(): void {
    try {
      mkdirSync(dirname(this.preferencesFile), { recursive: true });
      writeFileSync(this.preferencesFile, `${JSON.stringify(this.preferences, null, 2)}\n`, "utf8");
    } catch (error) {
      console.error("保存更新偏好失败", error);
    }
  }

  private updateState(patch: Partial<UpdateState>): void {
    this.state = {
      ...this.state,
      ...patch,
      channel: this.preferences.channel,
      autoDownload: this.preferences.autoDownload,
      updateDelayDays: this.preferences.updateDelayDays,
      dismissedVersion: this.preferences.dismissedVersion,
    };
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch (error) {
        console.error("更新状态通知失败", error);
      }
    }
  }

  getState(): UpdateState {
    return {
      ...this.state,
      ...(this.state.available ? { available: { ...this.state.available } } : {}),
      ...(this.state.delayedRelease ? { delayedRelease: { ...this.state.delayedRelease } } : {}),
      ...(this.state.progress ? { progress: { ...this.state.progress } } : {}),
    };
  }

  onChange(listener: (state: UpdateState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private ensurePrivateTokenLoaded(): Promise<void> {
    if (this.tokenLoadedPromise) return this.tokenLoadedPromise;
    if (!this.options.privateTokenStore) {
      this.tokenLoadedPromise = Promise.resolve();
      return this.tokenLoadedPromise;
    }
    this.tokenLoadedPromise = this.options.privateTokenStore
      .get()
      .then((raw) => {
        const token = raw?.trim() || undefined;
        this.options.driver.setPrivateToken?.(token);
        if (this.state.hasPrivateToken !== Boolean(token)) {
          this.updateState({ hasPrivateToken: Boolean(token) });
        }
      })
      .catch((error) => {
        console.error("读取更新 GitHub Token 失败", error);
      });
    return this.tokenLoadedPromise;
  }

  private showAvailableRelease(release: UpdateReleaseInfo): boolean {
    const now = this.now();
    const releaseUrl = release.releaseUrl ?? `${this.releasesUrl}/tag/v${release.version.replace(/^v/u, "")}`;
    let effectiveReleaseAt = releaseTimestamp(release.releaseDate);
    if (!Number.isFinite(effectiveReleaseAt)) {
      effectiveReleaseAt = releaseTimestamp(this.preferences.seenReleases?.[release.version]);
      if (!Number.isFinite(effectiveReleaseAt)) {
        effectiveReleaseAt = now;
        this.preferences.seenReleases = {
          ...this.preferences.seenReleases,
          [release.version]: new Date(now).toISOString(),
        };
        this.savePreferences();
      }
    }

    const delay = this.preferences.updateDelayDays;
    if (!this.state.manualCheck && delay === "never") {
      if (this.state.phase === "checking") {
        this.updateState({ phase: "idle", delayedRelease: undefined });
      }
      return false;
    }
    const numericDelay = delay === "never" ? 0 : delay;
    const availableAt = effectiveReleaseAt + numericDelay * DAY_MS;
    const delayed = !this.state.manualCheck && numericDelay > 0 && now < availableAt;
    const autoDownload = !delayed && this.preferences.autoDownload;
    const phase = delayed ? "up_to_date" : autoDownload ? "downloading" : "available";
    const available = delayed ? undefined : { ...release, releaseUrl };
    const delayedRelease = delayed
      ? { version: release.version, availableAt: new Date(availableAt).toISOString(), releaseUrl }
      : undefined;
    if (
      this.state.phase !== phase ||
      this.state.available?.version !== available?.version ||
      this.state.delayedRelease?.availableAt !== delayedRelease?.availableAt ||
      this.state.delayedRelease?.version !== delayedRelease?.version
    ) {
      this.updateState({
        phase,
        delayedRelease,
        available,
        progress: autoDownload ? { percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 } : undefined,
        error: undefined,
        errorStage: undefined,
        lastCheckedAt: new Date(now).toISOString(),
      });
    }
    return autoDownload;
  }

  start(): void {
    if (this.disposed) return;
    if (this.releasesUrl) void this.ensurePrivateTokenLoaded();
    if (!this.isEnabled()) return;
    if (!this.ensureDriverSubscribed()) return;

    const firstDelay = this.initialDelayMs > 0 ? this.initialDelayMs : this.pollIntervalMs;
    if (firstDelay > 0 && this.preferences.updateDelayDays !== "never") this.scheduleAutoCheck(firstDelay);
  }

  private ensureDriverSubscribed(): boolean {
    if (this.disposed || !this.isEnabled()) return false;
    if (this.unsubscribeDriver) return false;

    this.options.driver.configure({
      autoDownload: this.preferences.autoDownload,
    });
    void this.options.driver.setProxy(this.proxyValue).catch((error) => {
      console.error("配置更新代理失败", error);
    });

    this.unsubscribeDriver = this.options.driver.subscribe({
      onChecking: () => {
        if (this.ignoreDriverEvents() || this.state.phase === "downloading" || this.state.phase === "downloaded") return;
        this.updateState({ phase: "checking", error: undefined, errorStage: undefined });
      },
      onAvailable: (release) => {
        if (this.ignoreDriverEvents() || this.state.phase === "downloaded") return;
        this.showAvailableRelease(release);
      },
      onNotAvailable: () => {
        if (this.ignoreDriverEvents() || this.state.phase === "downloading" || this.state.phase === "downloaded") return;
        this.updateState({
          phase: "up_to_date",
          available: undefined,
          delayedRelease: undefined,
          progress: undefined,
          error: undefined,
          errorStage: undefined,
          lastCheckedAt: new Date(this.now()).toISOString(),
        });
      },
      onProgress: (progress) => {
        if (this.ignoreDriverEvents() || this.state.phase !== "downloading") return;
        this.updateState({
          phase: "downloading",
          progress: {
            percent: Math.max(0, Math.min(100, progress.percent)),
            bytesPerSecond: Math.max(0, progress.bytesPerSecond),
            transferred: Math.max(0, progress.transferred),
            total: Math.max(0, progress.total),
          },
          error: undefined,
        });
      },
      onDownloaded: (release) => {
        if (this.ignoreDriverEvents()) return;
        const releaseUrl = release.releaseUrl ?? `${this.releasesUrl}/tag/v${release.version.replace(/^v/u, "")}`;
        this.updateState({
          phase: "downloaded",
          available: { ...release, releaseUrl },
          delayedRelease: undefined,
          progress: {
            percent: 100,
            bytesPerSecond: 0,
            transferred: this.state.progress?.total ?? 0,
            total: this.state.progress?.total ?? 0,
          },
          error: undefined,
          lastCheckedAt: new Date(this.now()).toISOString(),
        });
      },
      onError: (message) => {
        // Squirrel may fail asynchronously after quitAndInstall (e.g. signing).
        // Keep those failures visible while filtering interrupted downloads.
        if (this.disposed || this.downloadInterrupted || this.state.phase === "paused") return;
        this.reportError(message);
      },
    });
    return true;
  }

  private reportError(error: unknown): void {
    const phase = this.state.phase;
    const errorStage = phase === "installing" ? "install"
      : phase === "downloading" ? "download"
      : this.state.errorStage ?? "check";
    const formatted = formatUpdaterError(error);
    const shouldFallbackQuit = this.installingForQuit;
    this.clearInstallOnQuitWatchdog();
    this.updateState({
      phase: "error",
      installOnQuitPending: false,
      progress: undefined,
      error: formatted,
      errorStage,
      lastCheckedAt: new Date(this.now()).toISOString(),
    });
    if (shouldFallbackQuit) {
      this.options.onInstallOnQuitFallback?.(formatted);
    }
  }

  private clearInstallOnQuitWatchdog(): void {
    this.installingForQuit = false;
    this.clearInstallOnQuitTimer();
  }

  private clearInstallOnQuitTimer(): void {
    if (this.installOnQuitTimer) {
      clearTimeout(this.installOnQuitTimer);
      this.installOnQuitTimer = undefined;
    }
  }

  /**
   * `quitAndInstall` normally exits the process immediately. Keep a bounded
   * handoff watchdog for both restart and quit-on-exit installs so a native
   * updater that returns without taking over cannot strand the renderer in an
   * endless installing state.
   */
  private armInstallHandoffWatchdog(): void {
    this.clearInstallOnQuitTimer();
    const timeoutMs = this.options.installOnQuitHandoffTimeoutMs ?? DEFAULT_INSTALL_ON_QUIT_HANDOFF_TIMEOUT_MS;
    if (timeoutMs <= 0 || this.disposed || this.state.phase !== "installing") return;
    this.installOnQuitTimer = setTimeout(() => {
      this.installOnQuitTimer = undefined;
      if (this.disposed || this.state.phase !== "installing") return;
      this.reportError(new Error("安装更新未能接管应用，请重试或退出应用后重新打开。"));
    }, timeoutMs);
    this.installOnQuitTimer.unref?.();
  }

  private scheduleAutoCheck(delayMs: number): void {
    clearTimeout(this.autoCheckTimer);
    this.autoCheckTimer = setTimeout(() => {
      this.autoCheckTimer = undefined;
      void this.checkForUpdates().finally(() => {
        if (this.autoCheckTimer === undefined) this.scheduleNextAutoCheck();
      });
    }, delayMs);
  }

  private scheduleNextAutoCheck(): void {
    if (this.disposed || !this.unsubscribeDriver || this.pollIntervalMs <= 0 || this.preferences.updateDelayDays === "never") return;
    const remainingBackoff = this.nextAllowedAutoCheckAt - this.now();
    this.scheduleAutoCheck(remainingBackoff > 0 ? remainingBackoff : this.pollIntervalMs);
  }

  async setProxy(proxy: string | NetworkProxySettings | undefined): Promise<void> {
    this.proxyValue = typeof proxy === "string" ? (proxy.trim() || undefined) : proxy;
    if (!this.isEnabled() || !this.unsubscribeDriver) return;
    await this.options.driver.setProxy(this.proxyValue).catch((error) => {
      console.error("同步更新代理失败", error);
    });
  }

  private ignoreDriverEvents(): boolean {
    return this.disposed || this.downloadInterrupted || this.state.phase === "paused" || this.state.phase === "installing";
  }

  onWindowFocused(): void {
    if (this.preferences.updateDelayDays === "never") return;
    const now = this.now();
    if (now < this.nextAllowedAutoCheckAt) return;
    if (this.lastCheckTimestamp !== undefined && now - this.lastCheckTimestamp < this.focusCheckCooldownMs) return;
    void this.checkForUpdates();
  }

  async checkForUpdates({ manual = false }: { manual?: boolean } = {}): Promise<UpdateState> {
    if (this.disposed || !this.isEnabled()) return this.getState();
    this.ensureDriverSubscribed();
    if (!manual && this.preferences.updateDelayDays === "never") return this.getState();
    if (!manual && this.now() < this.nextAllowedAutoCheckAt) return this.getState();
    if (this.state.phase === "checking" || this.checkingGeneration === this.operationGeneration) {
      if (manual && !this.state.manualCheck && (this.state.phase === "checking" || this.state.delayedRelease)) {
        this.updateState({ manualCheck: true });
      }
      return this.getState();
    }
    if (this.state.phase === "downloading" || this.state.phase === "paused" || this.state.phase === "installing") {
      return this.getState();
    }
    if (this.state.phase === "downloaded") {
      if (manual) this.updateState({ manualCheck: true });
      return this.getState();
    }

    const generation = ++this.operationGeneration;
    this.checkingGeneration = generation;
    this.downloadInterrupted = false;
    this.lastCheckTimestamp = this.now();
    this.updateState({ phase: "checking", manualCheck: manual, error: undefined, errorStage: undefined });
    try {
      await this.ensurePrivateTokenLoaded();
      if (this.disposed || generation !== this.operationGeneration) return this.getState();
      await this.options.driver.checkForUpdates({
        shouldAutoDownload: (release) => !this.ignoreDriverEvents() && generation === this.operationGeneration
          && this.showAvailableRelease(release),
      });
    } catch (error) {
      if (!this.disposed && generation === this.operationGeneration && this.state.phase !== "error") {
        this.reportError(error);
      }
    } finally {
      if (this.checkingGeneration === generation) this.checkingGeneration = undefined;
      if (!this.disposed && generation === this.operationGeneration) {
        if (this.state.phase !== "error") {
          this.autoCheckFailures = 0;
          this.nextAllowedAutoCheckAt = 0;
        } else if (!manual) {
          this.nextAllowedAutoCheckAt = this.now() + FIRST_AUTO_CHECK_RETRY_MS * 2 ** this.autoCheckFailures;
          this.autoCheckFailures = Math.min(this.autoCheckFailures + 1, 3);
        }
        this.scheduleNextAutoCheck();
      }
    }
    return this.getState();
  }

  async downloadUpdate(): Promise<UpdateState> {
    if (this.disposed || !this.isEnabled()) return this.getState();
    if (this.state.phase === "paused") return this.resumeDownload();
    if (this.state.phase === "downloading" || this.state.phase === "downloaded" || this.state.phase === "installing") {
      return this.getState();
    }
    if (this.state.phase !== "available" && this.state.phase !== "error") {
      return this.checkForUpdates({ manual: true });
    }
    return this.runDownload(false);
  }

  private async runDownload(resume: boolean): Promise<UpdateState> {
    const generation = ++this.operationGeneration;
    this.downloadInterrupted = false;
    this.updateState({
      phase: "downloading",
      manualCheck: true,
      error: undefined,
      errorStage: undefined,
      progress: { percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 },
    });
    if (this.disposed || generation !== this.operationGeneration) return this.getState();
    try {
      if (resume) await this.options.driver.resumeDownload();
      else await this.options.driver.downloadUpdate();
    } catch (error) {
      if (!this.disposed && generation === this.operationGeneration && this.state.phase !== "error") {
        this.reportError(error);
      }
    }
    return this.getState();
  }

  async pauseDownload(): Promise<UpdateState> {
    if (this.disposed || this.state.phase !== "downloading") return this.getState();
    ++this.operationGeneration;
    this.downloadInterrupted = true;
    this.updateState({
      phase: "paused",
      progress: { percent: 0, transferred: 0, total: 0, ...this.state.progress, bytesPerSecond: 0 },
      error: undefined,
    });
    await this.options.driver.pauseDownload();
    return this.getState();
  }

  async resumeDownload(): Promise<UpdateState> {
    if (this.disposed || this.state.phase !== "paused") return this.getState();
    return this.runDownload(true);
  }

  async cancelDownload(): Promise<UpdateState> {
    if (this.disposed || (this.state.phase !== "downloading" && this.state.phase !== "paused")) return this.getState();
    ++this.operationGeneration;
    this.downloadInterrupted = true;
    this.updateState({ phase: "available", progress: undefined, error: undefined });
    await this.options.driver.cancelDownload();
    return this.getState();
  }

  dismiss(version?: string): UpdateState {
    const target = (version ?? this.state.available?.version)?.trim();
    if (!target) return this.getState();
    this.preferences = { ...this.preferences, dismissedVersion: target };
    this.savePreferences();
    this.updateState({ dismissedVersion: target });
    return this.getState();
  }

  async setPreferences(input: SetUpdatePreferencesInput): Promise<UpdateState> {
    const nextAutoDownload = typeof input.autoDownload === "boolean" ? input.autoDownload : this.preferences.autoDownload;
    const previousDelay = this.preferences.updateDelayDays;
    const nextDelay = isUpdateDelayDays(input.updateDelayDays) ? input.updateDelayDays : previousDelay;
    const autoDownloadChanged = nextAutoDownload !== this.preferences.autoDownload;
    if (!autoDownloadChanged && nextDelay === previousDelay) return this.getState();

    this.preferences = {
      ...this.preferences,
      autoDownload: nextAutoDownload,
      updateDelayDays: nextDelay,
      channel: "latest",
    };
    this.savePreferences();

    if (autoDownloadChanged && this.isEnabled() && this.unsubscribeDriver) {
      this.options.driver.configure({
        autoDownload: this.preferences.autoDownload,
      });
    }

    if (nextDelay === "never") {
      clearTimeout(this.autoCheckTimer);
      this.autoCheckTimer = undefined;
      if (this.state.phase === "checking" && !this.state.manualCheck) {
        ++this.operationGeneration;
        this.checkingGeneration = undefined;
        this.updateState({ phase: "idle", delayedRelease: undefined });
      } else {
        this.updateState({ delayedRelease: undefined });
      }
      return this.getState();
    }

    if (previousDelay === "never") {
      this.scheduleNextAutoCheck();
    }

    const delayed = this.state.delayedRelease;
    if (delayed && previousDelay !== "never" && nextDelay !== previousDelay) {
      const availableAt = Date.parse(delayed.availableAt) + (nextDelay - previousDelay) * DAY_MS;
      this.updateState({ delayedRelease: { ...delayed, availableAt: new Date(availableAt).toISOString() } });
      if (availableAt <= this.now()) void this.checkForUpdates();
    } else {
      this.updateState({});
    }
    return this.getState();
  }

  async setPrivateToken(tokenInput: string): Promise<UpdateState> {
    if (!this.releasesUrl) return this.getState();
    const token = tokenInput.trim();
    if (!token || token.length > 500 || /\s/u.test(token)) {
      throw new Error("GitHub Token 格式不正确");
    }
    if (!this.options.privateTokenStore) {
      throw new Error("当前环境不支持保存 GitHub Token");
    }
    await this.options.privateTokenStore.set(token);
    this.tokenLoadedPromise = Promise.resolve();
    this.options.driver.setPrivateToken?.(token);
    this.updateState({ hasPrivateToken: true, error: undefined });
    if (this.isEnabled() && this.state.phase !== "installing") {
      return this.checkForUpdates({ manual: true });
    }
    return this.getState();
  }

  async clearPrivateToken(): Promise<UpdateState> {
    if (!this.releasesUrl) return this.getState();
    if (this.options.privateTokenStore) {
      await this.options.privateTokenStore.clear();
    }
    this.tokenLoadedPromise = Promise.resolve();
    this.options.driver.setPrivateToken?.(undefined);
    this.updateState({ hasPrivateToken: false });
    return this.getState();
  }

  scheduleInstallOnQuit(): UpdateState {
    if (!this.disposed && this.state.phase === "downloaded" && !this.state.installOnQuitPending) {
      this.updateState({ installOnQuitPending: true });
    }
    return this.getState();
  }

  cancelInstallOnQuit(): UpdateState {
    if (!this.disposed && this.state.installOnQuitPending) this.updateState({ installOnQuitPending: false });
    return this.getState();
  }

  /** True when the updater takes over quitting, false when normal shutdown should continue. */
  async runPendingInstallOnQuit(): Promise<boolean> {
    if (!this.state.installOnQuitPending) return false;
    this.installingForQuit = true;
    const result = await this.install({ restart: false, force: false });
    if (!result.started) {
      this.clearInstallOnQuitWatchdog();
      this.cancelInstallOnQuit();
      return false;
    }
    return true;
  }

  installAndRestart(input: InstallUpdateInput = {}): Promise<InstallUpdateResult> {
    return this.install({ restart: true, force: input.force === true });
  }

  private async install({ restart, force }: { restart: boolean; force: boolean }): Promise<InstallUpdateResult> {
    if (this.disposed || !this.isEnabled()) {
      return { started: false, error: this.state.reason ?? "当前模式不支持自动安装更新。" };
    }
    if (this.state.phase === "installing") {
      return { started: true };
    }
    if (this.state.phase !== "downloaded") {
      return { started: false, error: "更新包尚未下载完成。" };
    }

    try {
      const active = this.inspectActiveWork();
      if (!force && (active.activeExecutions > 0 || active.activeReasons.length > 0)) {
        return {
          started: false,
          needsConfirmation: true,
          activeExecutions: active.activeExecutions,
          activeReasons: active.activeReasons,
        };
      }

      this.updateState({ phase: "installing", installOnQuitPending: false, manualCheck: true, error: undefined, errorStage: undefined });
      await this.prepareForQuit();
      if (this.disposed) return { started: false, error: "更新服务已关闭。" };
      this.options.driver.quitAndInstall({ restart });
      if (this.state.error) return { started: false, error: this.state.error };
      this.armInstallHandoffWatchdog();
      return { started: true };
    } catch (error) {
      const formatted = formatUpdaterError(error);
      this.clearInstallOnQuitWatchdog();
      this.updateState({ phase: "error", installOnQuitPending: false, error: formatted, errorStage: "install" });
      return { started: false, error: formatted };
    }
  }

  dispose(): void {
    this.disposed = true;
    ++this.operationGeneration;
    clearTimeout(this.autoCheckTimer);
    this.autoCheckTimer = undefined;
    this.clearInstallOnQuitWatchdog();
    this.unsubscribeDriver?.();
    this.unsubscribeDriver = undefined;
    this.listeners.clear();
  }
}
