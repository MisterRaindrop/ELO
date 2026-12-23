import { execFile } from "node:child_process";

export const OFFICIAL_APP_ID = "com.misterraindrop.moshihub";
export const OFFICIAL_PACKAGE_NAME = "moshi-hub";
export const OFFICIAL_GITHUB_REPO = { owner: "MisterRaindrop", repo: "ELO" } as const;

export type UpdaterFeedConfig =
  | {
      provider: "github";
      owner: string;
      repo: string;
      host?: string;
      private?: boolean;
      token?: string;
      vPrefixedTagName?: boolean;
      tagNamePrefix?: string;
    }
  | {
      provider: "generic";
      url: string;
      channel?: string;
    };

export interface PackageBuildPublishMetadata {
  name?: string;
  version?: string;
  repository?: string | { url?: string };
  build?: {
    appId?: string;
    publish?: unknown;
    win?: {
      publisherName?: string | string[];
      verifyUpdateCodeSignature?: boolean;
    };
  };
}

export interface ResolvedFeedDecision {
  enabled: boolean;
  feed: UpdaterFeedConfig | null;
  releasesUrl: string | null;
  source: "explicit" | "env" | "app-update-yml" | "package-json" | "official-default" | "disabled";
  reason?: string;
}

export interface UpdaterShellErrorCode {
  code:
    | "FEED_DISABLED"
    | "INVALID_FEED"
    | "UNSIGNED_WINDOWS_RELEASE"
    | "WINDOWS_SIGNATURE_VERIFICATION_FAILED"
    | "UPDATE_DOWNLOAD_CANCELLED"
    | "UPDATE_NOT_DOWNLOADED";
}

export class UpdaterShellError extends Error {
  readonly code: UpdaterShellErrorCode["code"];

  constructor(code: UpdaterShellErrorCode["code"], message: string) {
    super(message);
    this.name = "UpdaterShellError";
    this.code = code;
  }
}

export interface DownloadedUpdateMetadata {
  version: string;
  releaseName?: string;
  releaseDate?: string;
  releaseNotes?: string;
  downloadedFile?: string;
  sha512?: string;
  /** Authenticode signer common name / publisher from update metadata or platform verifier. */
  publisherName?: string;
  /** Explicit signature verification status reported by updater metadata, if available. */
  signatureVerified?: boolean;
}

export interface UpdaterProgressInfo {
  percent: number;
  bytesPerSecond: number;
  transferred: number;
  total: number;
}

export type UpdaterShellStatus =
  | "disabled"
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "downloaded"
  | "error";

export interface UpdaterShellState {
  status: UpdaterShellStatus;
  feed: UpdaterFeedConfig | null;
  releasesUrl: string | null;
  windowsPublisherNames: string[];
  availableUpdate: DownloadedUpdateMetadata | null;
  downloadedUpdate: DownloadedUpdateMetadata | null;
  progress: UpdaterProgressInfo | null;
  lastError: string | null;
}

export interface AutoUpdaterAdapter {
  setFeedURL(feed: UpdaterFeedConfig): void;
  setAutoDownload(enabled: boolean): void;
  setAutoInstallOnAppQuit(enabled: boolean): void;
  checkForUpdates(): Promise<{ isUpdateAvailable: boolean; updateInfo?: DownloadedUpdateMetadata } | null>;
  downloadUpdate(): Promise<DownloadedUpdateMetadata | void>;
  cancelDownload?(): void;
  quitAndInstall(options?: { isSilent?: boolean; isForceRunAfter?: boolean }): void;
  on?(event: "download-progress", listener: (progress: UpdaterProgressInfo) => void): () => void;
}

export interface WindowsSignatureVerificationResult {
  valid: boolean;
  publisherName?: string;
  reason?: string;
}

export interface UpdaterShellOptions {
  adapter: AutoUpdaterAdapter;
  platform?: NodeJS.Platform;
  isPackaged?: boolean;
  /** Only for local development/testing; defaults to false so release builds always enforce Windows signing. */
  allowUnsignedWindowsDev?: boolean;
  /** App's own package.json metadata (required to avoid silently hardcoding upstream feed on forks). */
  packageMetadata?: PackageBuildPublishMetadata;
  /** Parsed app-update.yml publish entry if present in packaged resources. */
  packagedPublishConfig?: unknown;
  /** Explicit feed override (e.g. enterprise/self-hosted deployment). */
  explicitFeed?: UpdaterFeedConfig;
  /** Explicit Windows Authenticode publisherName allowlist (overrides package.json build.win.publisherName). */
  windowsPublisherNames?: readonly string[];
  /** Custom Windows Authenticode verification hook for downloaded installers/metadata. */
  verifyWindowsSignature?: (
    update: DownloadedUpdateMetadata,
    expectedPublishers: readonly string[],
  ) => WindowsSignatureVerificationResult | Promise<WindowsSignatureVerificationResult>;
  env?: NodeJS.ProcessEnv;
}

function parseGitHubFeed(raw: unknown): Extract<UpdaterFeedConfig, { provider: "github" }> | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.provider !== "github") return null;
  if (obj.protocol != null && obj.protocol !== "https") return null;
  const owner = typeof obj.owner === "string" ? obj.owner.trim() : "";
  const repo = typeof obj.repo === "string" ? obj.repo.trim() : "";
  if (!/^[a-z0-9-]+$/iu.test(owner) || !/^[a-z0-9_.-]+$/iu.test(repo) || repo === "." || repo === "..") {
    return null;
  }
  let host: string | undefined;
  if (obj.host != null) {
    if (typeof obj.host !== "string" || !/^[a-z0-9.-]+(?::\d+)?$/iu.test(obj.host)) return null;
    try {
      const parsed = new URL(`https://${obj.host}`);
      if (parsed.host !== "github.com" && parsed.host !== "api.github.com") {
        host = parsed.host;
      }
    } catch {
      return null;
    }
  }
  return {
    provider: "github",
    owner,
    repo,
    ...(host ? { host } : {}),
    ...(typeof obj.private === "boolean" ? { private: obj.private } : {}),
    ...(typeof obj.token === "string" && obj.token.trim() ? { token: obj.token.trim() } : {}),
    ...(typeof obj.vPrefixedTagName === "boolean" ? { vPrefixedTagName: obj.vPrefixedTagName } : {}),
    ...(typeof obj.tagNamePrefix === "string" ? { tagNamePrefix: obj.tagNamePrefix } : {}),
  };
}

function parseGenericFeed(raw: unknown): Extract<UpdaterFeedConfig, { provider: "generic" }> | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.provider !== "generic") return null;
  const rawUrl = typeof obj.url === "string" ? obj.url.trim() : "";
  if (!rawUrl) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  // Enforce HTTPS for self-hosted generic feeds (except explicit loopback for local testing).
  const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    return null;
  }
  const channel = typeof obj.channel === "string" && obj.channel.trim() ? obj.channel.trim() : undefined;
  return {
    provider: "generic",
    url: parsed.toString().replace(/\/+$/u, ""),
    ...(channel ? { channel } : {}),
  };
}

export function parsePublishFeedConfig(raw: unknown): UpdaterFeedConfig | null {
  const entry = Array.isArray(raw) ? raw[0] : raw;
  return parseGitHubFeed(entry) ?? parseGenericFeed(entry);
}

export function feedReleasesUrl(feed: UpdaterFeedConfig): string {
  if (feed.provider === "generic") {
    return feed.url;
  }
  return `https://${feed.host ?? "github.com"}/${feed.owner}/${feed.repo}/releases`;
}

function isOfficialPackageMetadata(metadata: PackageBuildPublishMetadata | undefined): boolean {
  if (!metadata) return false;
  const appId = metadata.build?.appId?.trim().toLowerCase();
  const pkgName = metadata.name?.trim().toLowerCase();
  if (appId !== OFFICIAL_APP_ID || pkgName !== OFFICIAL_PACKAGE_NAME) {
    return false;
  }
  const repoUrl =
    typeof metadata.repository === "string"
      ? metadata.repository
      : typeof metadata.repository?.url === "string"
        ? metadata.repository.url
        : undefined;
  if (repoUrl) {
    const normalized = repoUrl.trim().toLowerCase();
    if (!/github\.com[:/]misterraindrop\/elo(?:\.git|[/?#]|$)/u.test(normalized)) {
      return false;
    }
  }
  return true;
}

/**
 * Resolves the effective auto-update feed strictly honoring explicit config, env overrides,
 * packaged `app-update.yml`, and the app's own `package.json` `build.publish`.
 *
 * CRITICAL AUDIT FIX: NEVER silently hardcodes `MisterRaindrop/ELO` over a fork's or
 * self-hosted build's own configuration! Unconfigured forks cleanly disable auto-updates.
 */
export function resolveUpdaterFeed(options: {
  explicitFeed?: UpdaterFeedConfig;
  packagedPublishConfig?: unknown;
  packageMetadata?: PackageBuildPublishMetadata;
  env?: NodeJS.ProcessEnv;
}): ResolvedFeedDecision {
  if (options.explicitFeed) {
    const validated = parsePublishFeedConfig(options.explicitFeed);
    if (!validated) {
      return {
        enabled: false,
        feed: null,
        releasesUrl: null,
        source: "disabled",
        reason: "invalid explicit update feed configuration",
      };
    }
    return {
      enabled: true,
      feed: validated,
      releasesUrl: feedReleasesUrl(validated),
      source: "explicit",
    };
  }

  const env = options.env ?? {};
  const envGenericUrl = env.ELO_UPDATE_FEED_URL?.trim();
  if (envGenericUrl) {
    const validated = parseGenericFeed({ provider: "generic", url: envGenericUrl });
    if (!validated) {
      return {
        enabled: false,
        feed: null,
        releasesUrl: null,
        source: "disabled",
        reason: "invalid ELO_UPDATE_FEED_URL",
      };
    }
    return {
      enabled: true,
      feed: validated,
      releasesUrl: feedReleasesUrl(validated),
      source: "env",
    };
  }

  const envOwner = env.ELO_UPDATE_OWNER?.trim();
  const envRepo = env.ELO_UPDATE_REPO?.trim();
  if (envOwner || envRepo) {
    const validated = parseGitHubFeed({ provider: "github", owner: envOwner, repo: envRepo });
    if (!validated) {
      return {
        enabled: false,
        feed: null,
        releasesUrl: null,
        source: "disabled",
        reason: "incomplete or invalid ELO_UPDATE_OWNER / ELO_UPDATE_REPO",
      };
    }
    return {
      enabled: true,
      feed: validated,
      releasesUrl: feedReleasesUrl(validated),
      source: "env",
    };
  }

  if (options.packagedPublishConfig !== undefined) {
    const validated = parsePublishFeedConfig(options.packagedPublishConfig);
    if (validated) {
      return {
        enabled: true,
        feed: validated,
        releasesUrl: feedReleasesUrl(validated),
        source: "app-update-yml",
      };
    }
    return {
      enabled: false,
      feed: null,
      releasesUrl: null,
      source: "disabled",
      reason: "app-update.yml present but contains no supported feed",
    };
  }

  if (options.packageMetadata?.build?.publish !== undefined) {
    const validated = parsePublishFeedConfig(options.packageMetadata.build.publish);
    if (validated) {
      return {
        enabled: true,
        feed: validated,
        releasesUrl: feedReleasesUrl(validated),
        source: "package-json",
      };
    }
    return {
      enabled: false,
      feed: null,
      releasesUrl: null,
      source: "disabled",
      reason: "package.json build.publish contains no supported feed",
    };
  }

  if (isOfficialPackageMetadata(options.packageMetadata)) {
    const feed: UpdaterFeedConfig = {
      provider: "github",
      owner: OFFICIAL_GITHUB_REPO.owner,
      repo: OFFICIAL_GITHUB_REPO.repo,
      vPrefixedTagName: true,
    };
    return {
      enabled: true,
      feed,
      releasesUrl: feedReleasesUrl(feed),
      source: "official-default",
    };
  }

  return {
    enabled: false,
    feed: null,
    releasesUrl: null,
    source: "disabled",
    reason: "unconfigured-fork-feed",
  };
}

export function resolveWindowsPublisherNames(
  explicit?: readonly string[],
  packageMetadata?: PackageBuildPublishMetadata,
): string[] {
  const raw = explicit ?? packageMetadata?.build?.win?.publisherName;
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list
    .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
    .filter((entry) => entry.length > 0);
}

export function extractCommonNameFromSubject(subject: string): string | null {
  const quoted = /(?:^|,\s*)CN="((?:[^"]|"")+)"(?:\s*,|\s*$)/iu.exec(subject);
  if (quoted?.[1]) {
    return quoted[1].replace(/""/gu, '"').trim();
  }
  const unquoted = /(?:^|,\s*)CN=([^,]+)(?:\s*,|\s*$)/iu.exec(subject);
  if (unquoted?.[1]) {
    return unquoted[1].trim();
  }
  return null;
}

export function matchWindowsSignerSubject(
  subject: string,
  expectedPublishers: readonly string[],
): string | null {
  const trimmedSubject = subject.trim();
  if (!trimmedSubject || expectedPublishers.length === 0) return null;
  const cn = extractCommonNameFromSubject(trimmedSubject);
  for (const expected of expectedPublishers) {
    const normalizedExpected = expected.trim().toLowerCase();
    if (!normalizedExpected) continue;
    if (cn && cn.toLowerCase() === normalizedExpected) {
      return cn;
    }
    if (trimmedSubject.toLowerCase() === normalizedExpected) {
      return trimmedSubject;
    }
  }
  return null;
}

export type AuthenticodeExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout?: number; windowsHide?: boolean; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

const POWERSHELL_AUTHENTICODE_SCRIPT = [
  "$sig = Get-AuthenticodeSignature -LiteralPath $env:ELO_UPDATE_FILE_PATH;",
  "[PSCustomObject]@{",
  "  Status = [string]$sig.Status;",
  "  StatusMessage = [string]$sig.StatusMessage;",
  "  Subject = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Subject } else { '' };",
  "  Thumbprint = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Thumbprint } else { '' }",
  "} | ConvertTo-Json -Compress",
].join(" ");

function defaultExecFileAsync(
  file: string,
  args: readonly string[],
  options: { timeout?: number; windowsHide?: boolean; env?: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { ...options, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

/**
 * OS-level Windows Authenticode verifier invoking PowerShell `Get-AuthenticodeSignature`
 * against the downloaded installer file on disk. Fails closed whenever `downloadedFile` is
 * missing, not running on `win32`, `Status !== "Valid"`, or signer subject does not match
 * `expectedPublishers`. NEVER accepts feed metadata (`update.publisherName`) alone.
 */
export async function verifyWindowsAuthenticodeSignature(
  update: DownloadedUpdateMetadata,
  expectedPublishers: readonly string[],
  options: {
    hostPlatform?: NodeJS.Platform;
    execFileImpl?: AuthenticodeExecFileFn;
    timeoutMs?: number;
  } = {},
): Promise<WindowsSignatureVerificationResult> {
  if (expectedPublishers.length === 0) {
    return { valid: false, reason: "no expected Windows publisherName configured" };
  }
  if (update.signatureVerified === false) {
    return { valid: false, publisherName: update.publisherName, reason: "update signature marked invalid" };
  }
  const filePath = update.downloadedFile?.trim();
  if (!filePath) {
    return {
      valid: false,
      reason: "Windows release update is missing downloadedFile path for OS Authenticode verification",
    };
  }
  const hostPlatform = options.hostPlatform ?? process.platform;
  if (hostPlatform !== "win32") {
    return {
      valid: false,
      reason: "OS Authenticode verification requires Windows (win32) or an explicit verifyWindowsSignature verifier",
    };
  }

  const execImpl = options.execFileImpl ?? defaultExecFileAsync;
  let stdout: string;
  try {
    const result = await execImpl(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", POWERSHELL_AUTHENTICODE_SCRIPT],
      {
        timeout: options.timeoutMs ?? 15_000,
        windowsHide: true,
        env: { ...process.env, ELO_UPDATE_FILE_PATH: filePath },
      },
    );
    stdout = result.stdout.trim();
  } catch (error) {
    return {
      valid: false,
      reason: `Windows Authenticode verification command failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  let parsed: { Status?: unknown; StatusMessage?: unknown; Subject?: unknown } | null = null;
  try {
    parsed = JSON.parse(stdout) as { Status?: unknown; StatusMessage?: unknown; Subject?: unknown };
  } catch {
    return { valid: false, reason: "Windows Authenticode verification returned malformed JSON" };
  }

  const status = typeof parsed?.Status === "string" ? parsed.Status.trim() : "";
  const subject = typeof parsed?.Subject === "string" ? parsed.Subject.trim() : "";
  const statusMessage = typeof parsed?.StatusMessage === "string" ? parsed.StatusMessage.trim() : "";

  if (status !== "Valid") {
    return {
      valid: false,
      publisherName: extractCommonNameFromSubject(subject) ?? undefined,
      reason: `Windows Authenticode signature status is "${status || "Unknown"}"${statusMessage ? `: ${statusMessage}` : ""}`,
    };
  }

  const matchedPublisher = matchWindowsSignerSubject(subject, expectedPublishers);
  if (!matchedPublisher) {
    const actualCn = extractCommonNameFromSubject(subject) ?? (subject || "unknown");
    return {
      valid: false,
      publisherName: actualCn,
      reason: `Windows Authenticode signer "${actualCn}" does not match configured publisherName allowlist`,
    };
  }

  return { valid: true, publisherName: matchedPublisher };
}

/**
 * Thin auto-updater facade for the Electron shell enforcing:
 * 1. Respect for fork & self-hosted `package.json` / explicit feed configuration.
 * 2. Windows code-signature / `publisherName` verification in release mode before install.
 */
export class UpdaterShell {
  private readonly platform: NodeJS.Platform;
  private readonly isPackaged: boolean;
  private readonly allowUnsignedWindowsDev: boolean;
  private readonly feedDecision: ResolvedFeedDecision;
  private readonly windowsPublisherNames: string[];
  private readonly listeners = new Set<(state: UpdaterShellState) => void>();
  private readonly unsubscribeProgress?: () => void;

  private state: UpdaterShellState;
  private operationGeneration = 0;

  constructor(private readonly options: UpdaterShellOptions) {
    this.platform = options.platform ?? process.platform;
    this.isPackaged = options.isPackaged ?? true;
    this.allowUnsignedWindowsDev = options.allowUnsignedWindowsDev ?? false;
    this.feedDecision = resolveUpdaterFeed({
      explicitFeed: options.explicitFeed,
      packagedPublishConfig: options.packagedPublishConfig,
      packageMetadata: options.packageMetadata,
      env: options.env,
    });
    this.windowsPublisherNames = resolveWindowsPublisherNames(
      options.windowsPublisherNames,
      options.packageMetadata,
    );

    this.state = {
      status: this.feedDecision.enabled ? "idle" : "disabled",
      feed: this.feedDecision.feed,
      releasesUrl: this.feedDecision.releasesUrl,
      windowsPublisherNames: [...this.windowsPublisherNames],
      availableUpdate: null,
      downloadedUpdate: null,
      progress: null,
      lastError: this.feedDecision.enabled ? null : (this.feedDecision.reason ?? "updates disabled"),
    };

    if (this.feedDecision.enabled && this.feedDecision.feed) {
      this.options.adapter.setAutoDownload(false);
      this.options.adapter.setAutoInstallOnAppQuit(false);
      this.options.adapter.setFeedURL(this.feedDecision.feed);
    }

    if (this.options.adapter.on) {
      this.unsubscribeProgress = this.options.adapter.on("download-progress", (progress) => {
        if (this.state.status === "downloading") {
          this.updateState({ progress });
        }
      });
    }
  }

  get feedResolution(): ResolvedFeedDecision {
    return this.feedDecision;
  }

  getState(): UpdaterShellState {
    return {
      ...this.state,
      windowsPublisherNames: [...this.state.windowsPublisherNames],
    };
  }

  subscribe(listener: (state: UpdaterShellState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Returns whether Windows release-mode code-signature enforcement is active.
   */
  requiresWindowsCodeSignature(): boolean {
    return this.platform === "win32" && this.isPackaged && !this.allowUnsignedWindowsDev;
  }

  /**
   * Checks that Windows release builds declare a non-empty `publisherName` before allowing
   * auto-update installation.
   */
  assertWindowsSigningPolicyConfigured(): void {
    if (!this.requiresWindowsCodeSignature()) return;
    if (this.windowsPublisherNames.length === 0) {
      throw new UpdaterShellError(
        "UNSIGNED_WINDOWS_RELEASE",
        "Windows auto-update requires non-empty build.win.publisherName in release mode",
      );
    }
    if (this.options.packageMetadata?.build?.win?.verifyUpdateCodeSignature === false) {
      throw new UpdaterShellError(
        "UNSIGNED_WINDOWS_RELEASE",
        "Windows auto-update cannot disable verifyUpdateCodeSignature in release mode",
      );
    }
  }

  async checkForUpdates(): Promise<DownloadedUpdateMetadata | null> {
    if (!this.feedDecision.enabled) {
      throw new UpdaterShellError(
        "FEED_DISABLED",
        `auto-update feed is disabled (${this.feedDecision.reason ?? "unconfigured"})`,
      );
    }
    this.assertWindowsSigningPolicyConfigured();
    if (this.state.status === "downloading") return this.state.availableUpdate;

    const generation = ++this.operationGeneration;
    this.updateState({ status: "checking", lastError: null });
    try {
      const result = await this.options.adapter.checkForUpdates();
      if (generation !== this.operationGeneration) return this.state.availableUpdate;
      if (!result || !result.isUpdateAvailable || !result.updateInfo) {
        this.updateState({ status: "idle", availableUpdate: null });
        return null;
      }
      this.updateState({ status: "available", availableUpdate: result.updateInfo });
      return result.updateInfo;
    } catch (error) {
      if (generation === this.operationGeneration) {
        const message = error instanceof Error ? error.message : String(error);
        this.updateState({ status: "error", lastError: message });
      }
      throw error;
    }
  }

  async downloadUpdate(): Promise<DownloadedUpdateMetadata> {
    if (!this.feedDecision.enabled) {
      throw new UpdaterShellError("FEED_DISABLED", "auto-update feed is disabled");
    }
    this.assertWindowsSigningPolicyConfigured();

    const generation = ++this.operationGeneration;
    const assertCurrentDownload = (): void => {
      if (generation !== this.operationGeneration) {
        throw new UpdaterShellError("UPDATE_DOWNLOAD_CANCELLED", "update download was cancelled");
      }
    };
    this.updateState({ status: "downloading", lastError: null, progress: null });
    try {
      assertCurrentDownload();
      const returned = await this.options.adapter.downloadUpdate();
      assertCurrentDownload();
      const metadata: DownloadedUpdateMetadata =
        returned ??
        this.state.availableUpdate ?? {
          version: "unknown",
        };

      // Validate Windows signature eagerly once download finishes so unsigned metadata is rejected immediately.
      await this.verifyWindowsUpdateOrThrow(metadata);
      assertCurrentDownload();

      this.updateState({
        status: "downloaded",
        downloadedUpdate: metadata,
        progress: { percent: 100, bytesPerSecond: 0, transferred: 1, total: 1 },
      });
      return metadata;
    } catch (error) {
      if (generation === this.operationGeneration) {
        const message = error instanceof Error ? error.message : String(error);
        this.updateState({ status: "error", lastError: message, downloadedUpdate: null });
      }
      throw error;
    }
  }

  cancelDownload(): void {
    const generation = this.state.status === "downloading" ? ++this.operationGeneration : undefined;
    try {
      this.options.adapter.cancelDownload?.();
    } finally {
      if (generation === this.operationGeneration) {
        this.updateState({
          status: this.state.availableUpdate ? "available" : "idle",
          progress: null,
        });
      }
    }
  }

  async quitAndInstall(options: { restart?: boolean } = {}): Promise<void> {
    if (!this.feedDecision.enabled) {
      throw new UpdaterShellError("FEED_DISABLED", "auto-update feed is disabled");
    }
    this.assertWindowsSigningPolicyConfigured();

    const downloaded = this.state.downloadedUpdate;
    if (!downloaded) {
      throw new UpdaterShellError("UPDATE_NOT_DOWNLOADED", "no verified update is downloaded and ready to install");
    }

    await this.verifyWindowsUpdateOrThrow(downloaded);

    const restart = options.restart ?? true;
    this.options.adapter.quitAndInstall({ isSilent: !restart, isForceRunAfter: restart });
  }

  dispose(): void {
    this.unsubscribeProgress?.();
    this.listeners.clear();
  }

  private async verifyWindowsUpdateOrThrow(update: DownloadedUpdateMetadata): Promise<void> {
    if (!this.requiresWindowsCodeSignature()) return;
    this.assertWindowsSigningPolicyConfigured();

    // Fail closed if the downloaded installer file path is missing: feed metadata alone
    // (such as `update.publisherName`) is NEVER accepted as proof of Windows code signing.
    if (!update.downloadedFile?.trim()) {
      throw new UpdaterShellError(
        "WINDOWS_SIGNATURE_VERIFICATION_FAILED",
        "Windows release update is missing downloadedFile path for OS Authenticode verification",
      );
    }
    if (update.signatureVerified === false) {
      throw new UpdaterShellError(
        "WINDOWS_SIGNATURE_VERIFICATION_FAILED",
        "Windows update signature marked invalid",
      );
    }

    const verifier = this.options.verifyWindowsSignature ?? verifyWindowsAuthenticodeSignature;
    const verdict = await verifier(update, this.windowsPublisherNames);
    if (!verdict || !verdict.valid) {
      throw new UpdaterShellError(
        "WINDOWS_SIGNATURE_VERIFICATION_FAILED",
        verdict?.reason ?? "Windows update signature verification failed",
      );
    }
  }

  private updateState(patch: Partial<UpdaterShellState>): void {
    this.state = {
      ...this.state,
      ...patch,
    };
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
