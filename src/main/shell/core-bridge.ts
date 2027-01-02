import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import {
  CoreLauncher,
  CoreRpcError,
  type CoreHandshakeResponse,
  type CoreLauncherOptions,
  type CoreLauncherState,
  type CoreLauncherStateEvent,
} from "./core-launcher";

/** Mirrors `elo_protocol::domain::DomainId` (kebab-case wire identifiers). */
export const CORE_ROUTING_DOMAINS = [
  "knowledge",
  "worktrees",
  "cli-update",
  "search",
  "usage-stats",
  "agent-hub",
  "terminal-delivery",
  "core-db",
  "bots",
  "connectors-mcp",
  "autopilot",
  "agents",
  "mobile",
  "voice-control",
] as const;

export type CoreRoutingDomainId = (typeof CORE_ROUTING_DOMAINS)[number];
export type CoreEngineTarget = "rust" | "legacy-node";

/**
 * Persisted in `<dataDirectory>/core-runtime/settings.json`.
 * Matches `crates/elo-core-runtime/src/router.rs` `DomainRoutingConfig` (`{ domains: { ... } }`)
 * while preserving the optional `defaultEngine` preference used by the Settings UI.
 */
export interface CoreDomainRoutingSettings {
  domains: Partial<Record<CoreRoutingDomainId, CoreEngineTarget>>;
  defaultEngine?: CoreEngineTarget;
}

export const CORE_BRIDGE_IPC_CHANNELS = {
  engineRoutingGet: "engine-routing:get",
  engineRoutingSet: "engine-routing:set",
  coreStatus: "elo-core:status",
  coreInvoke: "elo-core:invoke",
} as const;

export const CORE_BRIDGE_TRANSPORT_PORT_CHANNEL = "core:transport-port";
export const CORE_BRIDGE_LIFECYCLE_CHANNEL = "core:lifecycle";

export type CoreBridgeLifecycleState = "connected" | "reconnecting" | "disconnected";

export interface CoreBridgeLifecycleEvent {
  state: CoreBridgeLifecycleState;
  attempt?: number;
  instanceId?: string;
  reason?: string;
  timestamp: number;
}

export interface CoreBridgeStatus {
  state: CoreLauncherState;
  binaryPath: string | null;
  runtimeDir: string;
  settingsPath: string;
  handshake: CoreHandshakeResponse | null;
  restartCount: number;
  routing: CoreDomainRoutingSettings;
  rustDomainCount: number;
  attachedWindows: number;
  lastError: string | null;
}

export interface IpcMainLike {
  handle(
    channel: string,
    listener: (event: unknown, ...args: unknown[]) => unknown | Promise<unknown>,
  ): void;
  removeHandler?(channel: string): void;
}

export interface MainMessagePortLike {
  start?(): void;
  close?(): void;
  postMessage(message: unknown): void;
  on?(event: "message" | "close", listener: (...args: unknown[]) => void): void;
  removeListener?(event: "message" | "close", listener: (...args: unknown[]) => void): void;
}

export interface MessageChannelPairLike {
  port1: MainMessagePortLike;
  port2: unknown;
}

export interface AttachableWebContentsLike {
  id?: number;
  isDestroyed(): boolean;
  postMessage(channel: string, message: unknown, transfer?: unknown[]): void;
  send?(channel: string, ...args: unknown[]): void;
  once?(event: "destroyed", listener: () => void): void;
  removeListener?(event: "destroyed", listener: () => void): void;
}

export type AttachableWindowTarget = AttachableWebContentsLike | { webContents: AttachableWebContentsLike };

export interface ResolveEloCoreBinaryOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  resourcesPath?: string;
  appPath?: string;
  cwd?: string;
  exists?: (candidatePath: string) => boolean;
}

export interface CoreBridgeOptions {
  /** Electron userData / profile data directory. Settings live at `<dataDirectory>/core-runtime/settings.json`. */
  dataDirectory: string;
  /** Optional explicit runtimeDir override; defaults to `<dataDirectory>/core-runtime`. */
  runtimeDir?: string;
  /** Optional explicit binary path override; otherwise resolved via `resolveEloCoreBinaryPath`. */
  binaryPath?: string;
  /** Extra options forwarded to `CoreLauncher` when lazily constructed. */
  launcherOptions?: Omit<CoreLauncherOptions, "binaryPath" | "runtimeDir" | "profileDir">;
  /** Optional factory override for unit tests or custom launcher wiring. */
  createLauncher?: (options: CoreLauncherOptions) => CoreLauncher;
  /** Optional injectable `ipcMain` to auto-register bridge IPC channels. */
  ipcMain?: IpcMainLike;
  /** Sender trust predicate guarding all registered IPC invoke handlers. */
  isTrustedSender?: (event: unknown) => boolean;
  /** Injectable `MessageChannelMain` factory (defaults to Electron's `MessageChannelMain`). */
  createMessageChannel?: () => MessageChannelPairLike;
  /** Optional handler for inbound high-frequency frames arriving on attached renderer MessagePorts. */
  onPortMessage?: (webContents: AttachableWebContentsLike, data: unknown) => void;
  /** Called with a domain whose engine the user changed, once both sides know. */
  onDomainEngineChange?: (domain: CoreRoutingDomainId) => void;
  /** Binary discovery options (resourcesPath, appPath, cwd, exists). */
  binaryResolution?: Omit<ResolveEloCoreBinaryOptions, "env" | "platform">;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

const VALID_DOMAINS = new Set<string>(CORE_ROUTING_DOMAINS);

export function isCoreRoutingDomainId(value: unknown): value is CoreRoutingDomainId {
  return typeof value === "string" && VALID_DOMAINS.has(value);
}

export function isCoreEngineTarget(value: unknown): value is CoreEngineTarget {
  return value === "rust" || value === "legacy-node";
}

/** The Knowledge Base runs on `elo-core` unless the user chose Node for it. */
export function defaultCoreDomainRoutingSettings(): CoreDomainRoutingSettings {
  return {
    defaultEngine: "legacy-node",
    domains: { knowledge: "rust" },
  };
}

export function normalizeCoreDomainRoutingSettings(input: unknown): CoreDomainRoutingSettings {
  const base = defaultCoreDomainRoutingSettings();
  if (!input || typeof input !== "object") return base;
  const candidate = input as { defaultEngine?: unknown; domains?: unknown };
  const defaultEngine: CoreEngineTarget = isCoreEngineTarget(candidate.defaultEngine)
    ? candidate.defaultEngine
    : "legacy-node";
  const domains = base.domains;
  if (candidate.domains && typeof candidate.domains === "object" && !Array.isArray(candidate.domains)) {
    for (const [key, value] of Object.entries(candidate.domains as Record<string, unknown>)) {
      if (isCoreRoutingDomainId(key) && isCoreEngineTarget(value)) {
        domains[key] = value;
      }
    }
  }
  return { defaultEngine, domains };
}

export function readDomainRoutingSettingsFile(settingsPath: string): CoreDomainRoutingSettings {
  try {
    const raw = readFileSync(settingsPath, "utf8");
    return normalizeCoreDomainRoutingSettings(JSON.parse(raw));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return defaultCoreDomainRoutingSettings();
    }
    return defaultCoreDomainRoutingSettings();
  }
}

export function writeDomainRoutingSettingsFileAtomic(
  settingsPath: string,
  settings: CoreDomainRoutingSettings,
): CoreDomainRoutingSettings {
  const normalized = normalizeCoreDomainRoutingSettings(settings);
  const parentDir = dirname(settingsPath);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });

  const tmpPath = `${settingsPath}.${process.pid}.${randomUUID()}.tmp`;
  const payload = `${JSON.stringify(normalized, null, 2)}\n`;
  try {
    writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, settingsPath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error if temp file was never created.
    }
    throw error;
  }
  return normalized;
}

/**
 * Resolves the `elo-core` executable path across override, packaged app resources,
 * staged runtime bundle, and local Cargo release/debug outputs.
 */
export function resolveEloCoreBinaryPath(options: ResolveEloCoreBinaryOptions = {}): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const binName = platform === "win32" ? "elo-core.exe" : "elo-core";

  const candidates: string[] = [];
  const pushUnique = (candidate: string | undefined): void => {
    const trimmed = candidate?.trim();
    if (!trimmed || candidates.includes(trimmed)) return;
    candidates.push(trimmed);
  };

  // 1. Explicit env override
  pushUnique(env.ELO_CORE_BIN);

  // 2. Packaged Electron resources/bin/elo-core(.exe)
  const resourcesPath =
    options.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    pushUnique(join(resourcesPath, "bin", binName));
  }

  // 3-5. Workspace / app relative runtime & cargo targets
  const searchRoots: string[] = [];
  for (const root of [options.appPath, options.cwd ?? process.cwd()]) {
    const trimmed = root?.trim();
    if (trimmed && !searchRoots.includes(trimmed)) {
      searchRoots.push(trimmed);
    }
  }
  for (const root of searchRoots) {
    pushUnique(join(root, "build", "runtime", "bin", binName));
    pushUnique(join(root, "target", "release", binName));
    pushUnique(join(root, "target", "debug", binName));
  }

  for (const candidate of candidates) {
    if (exists(candidate)) {
      return candidate;
    }
  }
  return null;
}

function defaultCreateElectronMessageChannel(): MessageChannelPairLike | null {
  try {
    const req = createRequire(import.meta.url);
    const electron = req("electron") as { MessageChannelMain?: new () => MessageChannelPairLike };
    if (electron && typeof electron.MessageChannelMain === "function") {
      return new electron.MessageChannelMain();
    }
  } catch {
    // Running outside Electron runtime (e.g., pure Node tests without injected factory).
  }
  return null;
}

function mapLauncherStateToLifecycle(state: CoreLauncherState): CoreBridgeLifecycleState {
  if (state === "connected") return "connected";
  if (state === "starting" || state === "reconnecting") return "reconnecting";
  return "disconnected";
}

function unwrapWebContents(target: AttachableWindowTarget): AttachableWebContentsLike {
  return "webContents" in target ? target.webContents : target;
}

interface AttachedWindowEntry {
  webContents: AttachableWebContentsLike;
  port: MainMessagePortLike | null;
  closePort: () => void;
  detach: () => void;
}

export type DomainRoutingUpdateInput =
  | Partial<CoreDomainRoutingSettings>
  | { domain: CoreRoutingDomainId; target: CoreEngineTarget };

/**
 * Dual-track Rust (`elo-core`) / Legacy Node coordinator ready for lightweight wiring in `src/main/index.ts`.
 *
 * - Persists domain routing atomically to `<dataDirectory>/core-runtime/settings.json`
 * - Lazily starts `CoreLauncher` only when at least one domain (or `defaultEngine`) routes to `"rust"`
 *   or `ELO_CORE_AUTOSTART=1`
 * - Syncs routing updates via `core.set-domain-routing`
 * - Attaches isolated `MessageChannelMain` ports (`core:transport-port`) and pushes `core:lifecycle` events
 * - Registers `engine-routing:get`, `engine-routing:set`, `elo-core:status`, and `elo-core:invoke`
 */
export class CoreBridge {
  readonly dataDirectory: string;
  readonly runtimeDir: string;
  readonly settingsPath: string;

  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly attachedWindows = new Map<AttachableWebContentsLike, AttachedWindowEntry>();

  private settings: CoreDomainRoutingSettings;
  private launcher: CoreLauncher | null = null;
  private unsubscribeLauncher?: () => void;
  private unregisterIpcHandlers?: () => void;
  private startPromise: Promise<CoreHandshakeResponse> | null = null;
  private lastError: string | null = null;
  private shuttingDown = false;

  constructor(private readonly options: CoreBridgeOptions) {
    this.dataDirectory = options.dataDirectory;
    this.runtimeDir = options.runtimeDir ?? join(options.dataDirectory, "core-runtime");
    this.settingsPath = join(this.runtimeDir, "settings.json");
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.settings = readDomainRoutingSettingsFile(this.settingsPath);

    if (options.ipcMain) {
      this.registerIpc(options.ipcMain, options.isTrustedSender);
    }
  }

  get binaryPath(): string | null {
    if (this.options.binaryPath?.trim()) {
      return this.options.binaryPath.trim();
    }
    return resolveEloCoreBinaryPath({
      ...this.options.binaryResolution,
      env: this.env,
      platform: this.platform,
    });
  }

  /** Returns true when `domain` is explicitly routed to the native Rust `elo-core` engine. */
  isDomainRust(domain: CoreRoutingDomainId | string): boolean {
    if (!isCoreRoutingDomainId(domain)) return false;
    return this.settings.domains[domain] === "rust";
  }

  hasAnyRustRouting(settings: CoreDomainRoutingSettings = this.settings): boolean {
    if (settings.defaultEngine === "rust") return true;
    for (const domain of CORE_ROUTING_DOMAINS) {
      if (settings.domains[domain] === "rust") return true;
    }
    return false;
  }

  getRoutingSettings(): CoreDomainRoutingSettings {
    return {
      defaultEngine: this.settings.defaultEngine ?? "legacy-node",
      domains: { ...this.settings.domains },
    };
  }

  getStatus(): CoreBridgeStatus {
    let rustDomainCount = 0;
    for (const domain of CORE_ROUTING_DOMAINS) {
      if (this.settings.domains[domain] === "rust") rustDomainCount += 1;
    }
    return {
      state: this.launcher?.currentState ?? "stopped",
      binaryPath: this.binaryPath,
      runtimeDir: this.runtimeDir,
      settingsPath: this.settingsPath,
      handshake: this.launcher?.handshake ?? null,
      restartCount: this.launcher?.currentRestartCount ?? 0,
      routing: this.getRoutingSettings(),
      rustDomainCount,
      attachedWindows: this.attachedWindows.size,
      lastError: this.lastError,
    };
  }

  /**
   * Registers `engine-routing:get`, `engine-routing:set`, `elo-core:status`, and `elo-core:invoke`
   * on the provided `ipcMain` instance, guarded by `isTrustedSender`.
   */
  registerIpc(ipcMain: IpcMainLike, isTrustedSender?: (event: unknown) => boolean): () => void {
    this.unregisterIpcHandlers?.();

    const guard =
      <T>(handler: (event: unknown, ...args: unknown[]) => T | Promise<T>) =>
      async (event: unknown, ...args: unknown[]): Promise<T> => {
        if (isTrustedSender && !isTrustedSender(event)) {
          throw new CoreRpcError("FORBIDDEN", "Untrusted IPC sender");
        }
        return await handler(event, ...args);
      };

    ipcMain.handle(
      CORE_BRIDGE_IPC_CHANNELS.engineRoutingGet,
      guard(() => this.getRoutingSettings()),
    );
    ipcMain.handle(
      CORE_BRIDGE_IPC_CHANNELS.engineRoutingSet,
      guard(async (_event, input) => {
        if (!input || typeof input !== "object") {
          throw new CoreRpcError("INVALID_ARGUMENT", "engine-routing:set requires a routing settings payload");
        }
        return await this.setRoutingSettings(input as DomainRoutingUpdateInput);
      }),
    );
    ipcMain.handle(
      CORE_BRIDGE_IPC_CHANNELS.coreStatus,
      guard(() => this.getStatus()),
    );
    ipcMain.handle(
      CORE_BRIDGE_IPC_CHANNELS.coreInvoke,
      guard(async (_event, firstArg, secondArg) => {
        let method: string;
        let params: unknown = null;
        let timeoutMs: number | undefined;

        if (typeof firstArg === "string") {
          method = firstArg;
          params = secondArg ?? null;
        } else if (firstArg && typeof firstArg === "object") {
          const obj = firstArg as { method?: unknown; params?: unknown; timeoutMs?: unknown };
          if (typeof obj.method !== "string" || !obj.method.trim()) {
            throw new CoreRpcError("INVALID_ARGUMENT", 'elo-core:invoke requires a non-empty string "method"');
          }
          method = obj.method.trim();
          params = "params" in obj ? obj.params : null;
          timeoutMs = typeof obj.timeoutMs === "number" ? obj.timeoutMs : undefined;
        } else {
          throw new CoreRpcError("INVALID_ARGUMENT", 'elo-core:invoke requires a non-empty string "method"');
        }

        if (!method) {
          throw new CoreRpcError("INVALID_ARGUMENT", 'elo-core:invoke requires a non-empty string "method"');
        }
        return await this.callCore(method, params, timeoutMs !== undefined ? { timeoutMs } : undefined);
      }),
    );

    let unregistered = false;
    const unregister = (): void => {
      if (unregistered) return;
      unregistered = true;
      for (const channel of Object.values(CORE_BRIDGE_IPC_CHANNELS)) {
        ipcMain.removeHandler?.(channel);
      }
      if (this.unregisterIpcHandlers === unregister) {
        this.unregisterIpcHandlers = undefined;
      }
    };
    this.unregisterIpcHandlers = unregister;
    return unregister;
  }

  /**
   * Whether windows lose anything while `elo-core` is away. The Knowledge Base is reached from the
   * main process only and can run on Node, so it alone must not bring up the reconnect banner.
   */
  private windowsNeedCore(): boolean {
    const { knowledge: _knowledge, ...domains } = this.settings.domains;
    return this.shouldRunCore({ ...this.settings, domains });
  }

  private shouldRunCore(settings: CoreDomainRoutingSettings = this.settings): boolean {
    return this.hasAnyRustRouting(settings) || this.env.ELO_CORE_AUTOSTART === "1";
  }

  /**
   * Conditionally starts `elo-core` if any domain is routed to `"rust"` or `ELO_CORE_AUTOSTART=1`.
   * Returns `null` without spawning any process when all domains remain on legacy Node.
   */
  async initialize(): Promise<CoreHandshakeResponse | null> {
    if (this.shuttingDown) return null;
    if (!this.shouldRunCore()) {
      return null;
    }
    return await this.start();
  }

  /**
   * Lazily constructs and starts `CoreLauncher`, then syncs domain routing to `elo-core`.
   */
  async start(): Promise<CoreHandshakeResponse> {
    if (this.shuttingDown) {
      throw new CoreRpcError("UNAVAILABLE", "CoreBridge is shutting down");
    }
    if (this.launcher && this.launcher.currentState === "connected" && this.launcher.handshake) {
      return this.launcher.handshake;
    }
    if (this.startPromise) {
      return await this.startPromise;
    }

    const promise = (async () => {
      try {
        const launcher = this.ensureLauncher();
        const handshake = await launcher.start();
        this.lastError = null;
        await this.syncRoutingConfigToCore(launcher, this.settings);
        return handshake;
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        this.startPromise = null;
      }
    })();

    this.startPromise = promise;
    return await promise;
  }

  /**
   * Atomically updates `<dataDirectory>/core-runtime/settings.json`, lazily starts `elo-core`
   * when any domain routes to `"rust"`, and syncs domain changes via `core.set-domain-routing`.
   */
  async setRoutingSettings(input: DomainRoutingUpdateInput): Promise<CoreDomainRoutingSettings> {
    const previous = this.getRoutingSettings();
    let nextCandidate: CoreDomainRoutingSettings;

    if ("domain" in input && "target" in input && isCoreRoutingDomainId(input.domain)) {
      if (!isCoreEngineTarget(input.target)) {
        throw new CoreRpcError("INVALID_ARGUMENT", `invalid engine target: ${String(input.target)}`);
      }
      nextCandidate = {
        defaultEngine: previous.defaultEngine ?? "legacy-node",
        domains: { ...previous.domains, [input.domain]: input.target },
      };
    } else {
      const partial = input as Partial<CoreDomainRoutingSettings>;
      nextCandidate = {
        defaultEngine: isCoreEngineTarget(partial.defaultEngine)
          ? partial.defaultEngine
          : (previous.defaultEngine ?? "legacy-node"),
        domains: partial.domains !== undefined ? partial.domains : previous.domains,
      };
    }

    const persisted = writeDomainRoutingSettingsFileAtomic(this.settingsPath, nextCandidate);
    this.settings = persisted;
    try {
      await this.applyRouting(previous, persisted);
    } finally {
      for (const domain of CORE_ROUTING_DOMAINS) {
        if (previous.domains[domain] !== persisted.domains[domain]) this.options.onDomainEngineChange?.(domain);
      }
    }
    return this.getRoutingSettings();
  }

  private async applyRouting(previous: CoreDomainRoutingSettings, persisted: CoreDomainRoutingSettings): Promise<void> {
    const shouldRunCore = this.shouldRunCore(persisted);
    const coreRunning = this.launcher?.currentState === "connected";

    if (shouldRunCore && !coreRunning) {
      // `start()` syncs the full routing settings to core.
      await this.start();
      return;
    }

    if (this.launcher && this.launcher.currentState === "connected") {
      await this.syncChangedDomainsToCore(this.launcher, previous, persisted);
    }
  }

  /**
   * Invokes an RPC method on `elo-core`, lazily starting the core process if not yet connected.
   */
  async callCore<T = unknown>(
    method: string,
    params: unknown = null,
    options?: { timeoutMs?: number; signal?: AbortSignal; retryOnRetire?: boolean },
  ): Promise<T> {
    if (this.shuttingDown) {
      throw new CoreRpcError("UNAVAILABLE", "CoreBridge is shutting down");
    }
    if (!this.launcher || this.launcher.currentState === "stopped" || this.launcher.currentState === "failed") {
      await this.start();
    }
    if (!this.launcher) {
      throw new CoreRpcError("UNAVAILABLE", "elo-core launcher is not available", true);
    }
    return await this.launcher.call<T>(method, params, options);
  }

  /**
   * Attaches a `MessageChannelMain` transport port to `webContents` via
   * `core:transport-port` and pushes current + future `core:lifecycle` events over it.
   * Advertises renderer sends only when a receiver is registered on the port.
   */
  attachWindow(target: AttachableWindowTarget): () => void {
    const webContents = unwrapWebContents(target);
    if (this.shuttingDown || webContents.isDestroyed()) {
      return () => undefined;
    }

    // Replace any existing attachment for the same webContents cleanly.
    this.attachedWindows.get(webContents)?.detach();

    const receive = this.options.onPortMessage;
    const onPortMessage = (event: unknown): void => {
      if (!entry.port || webContents.isDestroyed()) return;
      const data = event && typeof event === "object" && "data" in event ? event.data : event;
      receive?.(webContents, data);
    };
    const closePort = (): void => {
      const port = entry.port;
      if (!port) return;
      entry.port = null;
      port.removeListener?.("close", closePort);
      port.removeListener?.("message", onPortMessage);
      try { port.close?.(); } catch { /* already closed */ }
    };
    const detach = (): void => {
      if (this.attachedWindows.get(webContents) !== entry) return;
      this.attachedWindows.delete(webContents);
      webContents.removeListener?.("destroyed", detach);
      closePort();
    };
    const entry: AttachedWindowEntry = { webContents, port: null, closePort, detach };
    this.attachedWindows.set(webContents, entry);
    webContents.once?.("destroyed", detach);
    try {
      const pair = this.options.createMessageChannel
        ? this.options.createMessageChannel()
        : defaultCreateElectronMessageChannel();
      if (pair) {
        const port = entry.port = pair.port1;
        const acceptsRendererMessages = Boolean(receive && port.on);
        if (acceptsRendererMessages) port.on?.("message", onPortMessage);
        port.on?.("close", closePort);
        port.start?.();
        webContents.postMessage(CORE_BRIDGE_TRANSPORT_PORT_CHANNEL, { acceptsRendererMessages }, [pair.port2]);
      }
    } catch {
      closePort();
    }

    // Only deliver initial lifecycle state when elo-core is active or configured to run.
    // Otherwise pushing "disconnected" would trigger a false CoreReconnectBanner in the renderer.
    if (this.windowsNeedCore()) {
      this.sendToEntry(entry, CORE_BRIDGE_LIFECYCLE_CHANNEL, this.buildLifecycleEvent());
    }

    return detach;
  }

  /**
   * Broadcasts an inbound stream frame (`snapshot:changed`, `terminal:data`, `core:lifecycle`, etc.)
   * over all attached window MessagePorts, falling back to `webContents.send` if needed.
   */
  pushEvent(channel: string, payload: unknown): void {
    for (const entry of [...this.attachedWindows.values()]) {
      if (entry.webContents.isDestroyed()) {
        entry.detach();
        continue;
      }
      this.sendToEntry(entry, channel, payload);
    }
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;

    this.unregisterIpcHandlers?.();
    this.unsubscribeLauncher?.();
    this.unsubscribeLauncher = undefined;

    for (const entry of [...this.attachedWindows.values()]) {
      entry.detach();
    }
    this.attachedWindows.clear();

    const launcher = this.launcher;
    this.launcher = null;
    if (launcher) {
      await launcher.stop();
    }
  }

  private ensureLauncher(): CoreLauncher {
    if (this.launcher) return this.launcher;
    const binaryPath = this.binaryPath;
    if (!binaryPath) {
      throw new CoreRpcError(
        "UNAVAILABLE",
        "elo-core binary not found (checked ELO_CORE_BIN, resources/bin, build/runtime/bin, target/release, target/debug)",
      );
    }

    const launcherOptions: CoreLauncherOptions = {
      ...this.options.launcherOptions,
      binaryPath,
      profileDir: this.dataDirectory,
      runtimeDir: this.runtimeDir,
      platform: this.platform,
      env: { ...this.env, ...this.options.launcherOptions?.env },
    };

    const launcher = this.options.createLauncher
      ? this.options.createLauncher(launcherOptions)
      : new CoreLauncher(launcherOptions);

    this.launcher = launcher;
    this.unsubscribeLauncher = launcher.subscribe((event) => {
      this.handleLauncherStateEvent(event);
    });
    return launcher;
  }

  private handleLauncherStateEvent(event: CoreLauncherStateEvent): void {
    this.lastError = event.lastError ?? (event.state === "connected" ? null : this.lastError);
    // "connected" always goes out: it takes down a banner from before the last domain was switched.
    if (event.state === "connected" || this.windowsNeedCore()) {
      this.pushEvent(CORE_BRIDGE_LIFECYCLE_CHANNEL, this.buildLifecycleEvent(event));
    }

    // Re-sync configured domain routing after an automatic reconnect/restart.
    if (event.state === "connected" && this.launcher && !this.startPromise) {
      void this.syncRoutingConfigToCore(this.launcher, this.settings).catch(() => undefined);
    }
  }

  private buildLifecycleEvent(event?: CoreLauncherStateEvent): CoreBridgeLifecycleEvent {
    const state = event?.state ?? this.launcher?.currentState ?? "stopped";
    const handshake = event?.handshake ?? this.launcher?.handshake ?? null;
    const restartCount = event?.restartCount ?? this.launcher?.currentRestartCount ?? 0;
    const reason = event?.lastError ?? this.lastError ?? undefined;
    const lifecycleState = mapLauncherStateToLifecycle(state);

    return {
      state: lifecycleState,
      ...(lifecycleState === "reconnecting" && restartCount > 0 ? { attempt: restartCount } : {}),
      ...(handshake?.instanceId ? { instanceId: handshake.instanceId } : {}),
      ...(reason ? { reason } : {}),
      timestamp: Date.now(),
    };
  }

  private async syncRoutingConfigToCore(
    launcher: CoreLauncher,
    settings: CoreDomainRoutingSettings,
  ): Promise<void> {
    for (const domain of CORE_ROUTING_DOMAINS) {
      const target = settings.domains[domain];
      if (!target) continue;
      await launcher.call("core.set-domain-routing", { domain, target });
    }
  }

  private async syncChangedDomainsToCore(
    launcher: CoreLauncher,
    previous: CoreDomainRoutingSettings,
    next: CoreDomainRoutingSettings,
  ): Promise<void> {
    for (const domain of CORE_ROUTING_DOMAINS) {
      const prevTarget: CoreEngineTarget = previous.domains[domain] ?? "legacy-node";
      const nextTarget: CoreEngineTarget = next.domains[domain] ?? "legacy-node";
      if (prevTarget !== nextTarget) {
        await launcher.call("core.set-domain-routing", { domain, target: nextTarget });
      }
    }
  }

  /** Only the subscribed document may receive a terminal frame. Never broadcast it. */
  trySendPort(webContents: AttachableWebContentsLike, channel: string, payload: unknown): boolean {
    const entry = this.attachedWindows.get(webContents);
    if (!entry?.port || webContents.isDestroyed()) return false;
    try {
      entry.port.postMessage({ channel, payload });
      return true;
    } catch {
      entry.closePort();
      return false;
    }
  }

  private sendToEntry(entry: AttachedWindowEntry, channel: string, payload: unknown): void {
    if (!this.trySendPort(entry.webContents, channel, payload) && !entry.webContents.isDestroyed()) {
      entry.webContents.send?.(channel, payload);
    }
  }
}
