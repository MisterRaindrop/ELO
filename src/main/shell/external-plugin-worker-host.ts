import { isAbsolute, relative, resolve } from "node:path";
import type { PluginCapabilityKind } from "../../shared/plugins/plugin-capabilities";
import { parsePluginManifest, pluginKey, type PluginManifest } from "../../shared/plugins/plugin-manifest";
import {
  PluginSupervisor,
  type PluginRunState,
  type PluginSupervisionConfig,
} from "../plugins/plugin-supervisor";
import type {
  PluginWorkerHandle,
  PluginWorkerStopIntent,
} from "../plugins/plugin-worker-process";
import { getPluginHostMethodSpec, PLUGIN_HOST_METHODS } from "../../shared/plugins/plugin-host-methods";
import { PluginCallError, type PluginHostCallOutcome } from "../../shared/plugins/plugin-protocol";
import type { PluginRemoteService } from "../plugins/plugin-remote-service";
import { ThirdPartyPluginInstaller } from "./plugin-installer";

/**
 * Built-in domains that run natively in Rust (`elo-core`) and must NEVER spawn a legacy Node worker.
 */
export const RUST_NATIVE_BUILTIN_PLUGINS: ReadonlySet<string> = new Set([
  "elo.knowledge",
  "moshi.knowledge",
  "moshihub.knowledge",
]);

const WORKER_ENV_ALLOWLIST = ["PATH", "HOME", "TMPDIR", "LANG", "NODE_ENV"] as const;

export function buildExternalWorkerEnv(
  baseEnv: NodeJS.ProcessEnv,
  plugin: { pluginKey: string; dataDir: string },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of WORKER_ENV_ALLOWLIST) {
    const value = baseEnv[key];
    if (typeof value === "string") env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.ELECTRON_RUN_AS_NODE = "1";
  env.ELO_PLUGIN_ID = plugin.pluginKey;
  env.ELO_PLUGIN_DATA_DIR = plugin.dataDir;
  return env;
}

export type ExternalPluginErrorCode =
  | "INVALID_MANIFEST"
  | "BUILTIN_RUST_DOMAIN"
  | "PLUGIN_DISABLED"
  | "PLUGIN_NOT_FOUND"
  | "PERMISSION_DENIED"
  | "UNSAFE_ENTRY_PATH"
  | "PLUGIN_ERRORED"
  | "WORKER_START_FAILED";

export class ExternalPluginHostError extends Error {
  readonly code: ExternalPluginErrorCode;

  constructor(code: ExternalPluginErrorCode, message: string) {
    super(message);
    this.name = "ExternalPluginHostError";
    this.code = code;
  }
}

export interface ExternalPluginDescriptor {
  /** Parsed or raw manifest JSON; always validated with `parsePluginManifest` before registration/spawn. */
  rawManifest: unknown;
  /** Absolute directory containing the plugin package on disk. */
  rootDir: string;
  /** Per-plugin writable data directory. */
  dataDir: string;
  /** Whether the user has enabled this external plugin. */
  enabled: boolean;
  /** Explicit capabilities granted by the user for this third-party plugin. */
  grantedCapabilities: readonly PluginCapabilityKind[];
}

export interface ExternalWorkerSpawnContext {
  pluginKey: string;
  manifest: PluginManifest;
  rootDir: string;
  entryPath: string;
  dataDir: string;
  env: Record<string, string>;
  executeHostCall(method: string, params: unknown, signal: AbortSignal): Promise<PluginHostCallOutcome>;
}

export interface ExternalPluginWorkerHostOptions {
  /** Enables persisted third-party plugin discovery and lifecycle management. */
  dataDirectory?: string;
  /** Scoped file access for installed plugins with remote:read consent. */
  remoteFiles?: PluginRemoteService;
  /** Factory that spawns the isolated worker process. Only invoked on-demand when a plugin is used. */
  spawnWorker(context: ExternalWorkerSpawnContext): Promise<PluginWorkerHandle>;
  /** Executes authorized host calls coming back from an external plugin worker. */
  executeHostCall?(
    pluginKey: string,
    method: string,
    params: unknown,
    signal: AbortSignal,
  ): Promise<PluginHostCallOutcome>;
  /** Maps a host-call method name to its required capability kind. Unknown methods are denied by default. */
  resolveRequiredCapability?(method: string): PluginCapabilityKind | null;
  /** Optional supervision config for per-plugin crash isolation & bounded restarts. */
  supervision?: Partial<PluginSupervisionConfig>;
  /** Base environment to sanitize for spawned workers. Defaults to `process.env`. */
  baseEnv?: NodeJS.ProcessEnv;
  /** Optional lifecycle hook for telemetry / UI status updates. */
  onStateChange?(event: { pluginKey: string; state: PluginRunState; reason?: string }): void;
}

interface RegisteredExternalPlugin {
  readonly key: string;
  readonly manifest: PluginManifest;
  readonly rootDir: string;
  readonly entryPath: string;
  readonly dataDir: string;
  readonly declaredCapabilities: ReadonlySet<PluginCapabilityKind>;
  readonly installed: boolean;
  enabled: boolean;
  generation: number;
  grantedCapabilities: Set<PluginCapabilityKind>;
}

interface ActiveWorkerSlot {
  handle: PluginWorkerHandle;
  activeRequests: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  stopping: boolean;
}

const DEFAULT_HOST_METHOD_CAPABILITIES: Readonly<Record<string, PluginCapabilityKind>> = {
  "hosts.list": "hosts:read",
  "remote.readFile": "remote:read",
  "remote.listDir": "remote:read",
  "agent.listSessions": "agent:read",
  "storage.read": "storage:own",
  "storage.write": "storage:own",
  "secrets.get": "secrets:own",
  "secrets.set": "secrets:own",
  "settings.get": "settings:own",
  "model.complete": "model:complete",
  "notifications.show": "notifications:show",
  "mcp.registerTool": "mcp:provide",
};

function resolveContainedEntryPath(rootDir: string, relativeMain: string): string {
  const resolvedRoot = resolve(rootDir);
  const resolvedEntry = resolve(resolvedRoot, relativeMain);
  const rel = relative(resolvedRoot, resolvedEntry);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new ExternalPluginHostError("UNSAFE_ENTRY_PATH", `plugin entry escapes rootDir: ${relativeMain}`);
  }
  return resolvedEntry;
}

/**
 * On-demand Node/Electron worker host for third-party external `@elo/plugin-sdk` plugins.
 *
 * - Spawns ZERO worker processes when no external plugins are enabled or invoked.
 * - Rejects built-in Rust domains (such as Knowledge) so Rust handles them natively.
 * - Strictly validates manifests and explicit user permission grants before spawning.
 * - Isolates crashes per external plugin with bounded restart supervision and clean shutdown.
 */
export class ExternalPluginWorkerHost {
  readonly installer?: ThirdPartyPluginInstaller;
  private readonly unsubscribeInstaller?: () => void;
  private readonly plugins = new Map<string, RegisteredExternalPlugin>();
  private readonly workers = new Map<string, ActiveWorkerSlot>();
  private readonly starting = new Map<string, Promise<PluginWorkerHandle>>();
  private readonly restartTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly supervisor: PluginSupervisor;
  private disposed = false;

  constructor(private readonly options: ExternalPluginWorkerHostOptions) {
    this.supervisor = new PluginSupervisor(options.supervision);
    if (options.dataDirectory !== undefined) {
      this.installer = new ThirdPartyPluginInstaller(options.dataDirectory);
      this.unsubscribeInstaller = this.installer.onBeforePluginChange(async (key) => {
        const entry = this.plugins.get(key);
        if (!entry?.installed) return;
        const starting = this.starting.get(key);
        this.plugins.delete(key);
        await this.stopPlugin(key);
        await starting?.catch(() => undefined);
        this.supervisor.reset(key);
      });
    }
  }

  /** Number of currently running external plugin worker processes. Zero at idle/startup. */
  get activeWorkerCount(): number {
    return this.workers.size;
  }

  listRegisteredPlugins(): Array<{
    pluginKey: string;
    enabled: boolean;
    state: PluginRunState;
    running: boolean;
    missingCapabilities: PluginCapabilityKind[];
  }> {
    return [...this.plugins.values()].map((entry) => ({
      pluginKey: entry.key,
      enabled: entry.enabled,
      state: this.supervisor.getState(entry.key),
      running: this.workers.has(entry.key),
      missingCapabilities: this.getMissingCapabilities(entry),
    }));
  }

  getPluginState(key: string): PluginRunState {
    return this.supervisor.getState(key);
  }

  /**
   * Registers an external plugin metadata descriptor WITHOUT spawning any worker process.
   */
  registerPlugin(descriptor: ExternalPluginDescriptor): PluginManifest {
    return this.register(descriptor, false);
  }

  private register(descriptor: ExternalPluginDescriptor, installed: boolean): PluginManifest {
    const parsed = parsePluginManifest(descriptor.rawManifest);
    if (!parsed.ok) {
      throw new ExternalPluginHostError("INVALID_MANIFEST", `invalid external plugin manifest: ${parsed.error}`);
    }
    const manifest = parsed.manifest;
    const key = pluginKey(manifest);

    if (RUST_NATIVE_BUILTIN_PLUGINS.has(key)) {
      throw new ExternalPluginHostError(
        "BUILTIN_RUST_DOMAIN",
        `plugin "${key}" runs natively in Rust elo-core and cannot be hosted as an external Node worker`,
      );
    }

    const entryPath = resolveContainedEntryPath(descriptor.rootDir, manifest.main);
    const declaredCapabilities = new Set<PluginCapabilityKind>(manifest.capabilities.map((cap) => cap.kind));

    const previous = this.plugins.get(key);
    if (previous && previous.installed !== installed) {
      throw new ExternalPluginHostError("INVALID_MANIFEST", `external plugin "${key}" is already registered`);
    }
    this.plugins.set(key, {
      key,
      manifest,
      rootDir: resolve(descriptor.rootDir),
      entryPath,
      dataDir: resolve(descriptor.dataDir),
      declaredCapabilities,
      installed,
      enabled: descriptor.enabled,
      generation: previous ? previous.generation + 1 : 0,
      grantedCapabilities: new Set(descriptor.grantedCapabilities),
    });

    return manifest;
  }

  updatePermissionGrants(key: string, granted: readonly PluginCapabilityKind[]): void {
    const entry = this.plugins.get(key);
    if (!entry) {
      throw new ExternalPluginHostError("PLUGIN_NOT_FOUND", `external plugin not registered: ${key}`);
    }
    if (entry.installed) {
      throw new ExternalPluginHostError("PERMISSION_DENIED", "Update installed plugin consent through the installer");
    }
    entry.grantedCapabilities = new Set(granted);
    // If a previously granted capability was revoked, immediately stop any active or starting worker.
    if (this.getMissingCapabilities(entry).length > 0 && (this.workers.has(key) || this.starting.has(key))) {
      void this.stopPlugin(key, "disable");
    }
  }

  async disablePlugin(key: string): Promise<void> {
    await this.setPluginEnabled(key, false);
  }

  async setPluginEnabled(key: string, enabled: boolean): Promise<void> {
    const entry = this.plugins.get(key);
    if (this.installer && (!entry || entry.installed)) {
      await this.installer.setEnabled(key, enabled);
      return;
    }
    if (!entry) {
      throw new ExternalPluginHostError("PLUGIN_NOT_FOUND", `external plugin not registered: ${key}`);
    }
    entry.enabled = enabled;
    if (!enabled) {
      entry.generation += 1;
      await this.stopPlugin(key, "disable");
    } else if (this.supervisor.getState(key) === "errored") {
      this.supervisor.reset(key);
    }
  }

  /**
   * Lazily spawns the external plugin worker on-demand (after validating enabled state & permission grants)
   * and executes an RPC request against it.
   */
  async invoke<T = unknown>(
    key: string,
    method: string,
    params: unknown,
    options: { timeoutMs?: number; label?: string; signal?: AbortSignal } = {},
  ): Promise<T> {
    const handle = await this.ensureWorkerStarted(key);
    const current = this.workers.get(key);
    const slot = current?.handle === handle ? current : undefined;
    if (slot) {
      slot.activeRequests += 1;
      this.clearIdleTimer(slot);
    }
    try {
      const result = await handle.request(
        method,
        params,
        options.timeoutMs ?? 30_000,
        options.label ?? `${key}:${method}`,
        options.signal,
      );
      return result as T;
    } finally {
      if (slot) {
        slot.activeRequests -= 1;
        this.scheduleIdleShutdown(key, slot);
      }
    }
  }

  /**
   * Ensures an enabled external plugin has a live worker, coalescing concurrent spawns.
   */
  async ensureWorkerStarted(key: string): Promise<PluginWorkerHandle> {
    return this.startWorker(key, true);
  }

  private async startWorker(key: string, resetRestarts: boolean): Promise<PluginWorkerHandle> {
    const current = this.plugins.get(key);
    if (!this.installer || (current && !current.installed)) {
      return this.startRegisteredWorker(key, resetRestarts);
    }
    const { started } = await this.installer.withInstalledPlugin(key, async (plugin, load) => {
      const entry = this.plugins.get(key);
      if (entry && !entry.installed) {
        const started = this.startRegisteredWorker(key, resetRestarts);
        void started.catch(() => undefined);
        return { started };
      }
      if (!plugin) throw new ExternalPluginHostError("PLUGIN_NOT_FOUND", `external plugin not installed: ${key}`);
      if (!plugin.enabled) throw new ExternalPluginHostError("PLUGIN_DISABLED", `external plugin "${key}" is disabled`);

      if (!this.workers.has(key) && !this.starting.has(key)) {
        const { manifest, dataDir } = await load().catch((error: unknown) => {
          throw new ExternalPluginHostError("INVALID_MANIFEST", error instanceof Error ? error.message : String(error));
        });
        // An explicit registration may have arrived while the package was being verified.
        if (!this.plugins.has(key)) {
          this.register({
            rawManifest: manifest, rootDir: plugin.installDir, dataDir, enabled: plugin.enabled,
            grantedCapabilities: plugin.consentedCapabilities,
          }, true);
        }
      }
      // Release the registry lock once the launch is tracked, so revocation
      // can invalidate an in-flight worker before it finishes starting.
      const started = this.startRegisteredWorker(key, resetRestarts);
      void started.catch(() => undefined);
      return { started };
    });
    return started;
  }

  private async startRegisteredWorker(key: string, resetRestarts: boolean): Promise<PluginWorkerHandle> {
    if (this.disposed) {
      throw new ExternalPluginHostError("PLUGIN_DISABLED", "external plugin worker host is disposed");
    }
    const entry = this.plugins.get(key);
    if (!entry) {
      throw new ExternalPluginHostError("PLUGIN_NOT_FOUND", `external plugin not registered: ${key}`);
    }
    if (!entry.enabled) {
      throw new ExternalPluginHostError("PLUGIN_DISABLED", `external plugin "${key}" is disabled`);
    }
    const missing = this.getMissingCapabilities(entry);
    if (missing.length > 0) {
      throw new ExternalPluginHostError(
        "PERMISSION_DENIED",
        `external plugin "${key}" lacks user permission grants: ${missing.join(", ")}`,
      );
    }
    if (this.supervisor.getState(key) === "errored") {
      throw new ExternalPluginHostError(
        "PLUGIN_ERRORED",
        `external plugin "${key}" is isolated in errored state after repeated crashes`,
      );
    }

    const existing = this.workers.get(key);
    if (existing && !existing.stopping) {
      return existing.handle;
    }

    const inFlight = this.starting.get(key);
    if (inFlight) {
      return await inFlight;
    }

    this.clearRestartTimer(key);
    const spawnPromise = this.spawnValidatedWorker(entry, resetRestarts).finally(() => {
      if (this.starting.get(key) === spawnPromise) {
        this.starting.delete(key);
      }
    });
    this.starting.set(key, spawnPromise);
    return await spawnPromise;
  }

  async stopPlugin(key: string, intent: PluginWorkerStopIntent = "disable"): Promise<void> {
    const entry = this.plugins.get(key);
    if (entry) {
      entry.generation += 1;
    }
    this.starting.delete(key);
    this.clearRestartTimer(key);
    const slot = this.workers.get(key);
    if (!slot) {
      this.supervisor.markExited(key, { crashed: false });
      this.emitState(key, "inactive", intent);
      return;
    }

    slot.stopping = true;
    this.clearIdleTimer(slot);
    this.workers.delete(key);
    try {
      await slot.handle.dispose(intent);
    } catch (error) {
      slot.handle.kill();
      throw error;
    } finally {
      this.supervisor.markExited(key, { crashed: false });
      this.emitState(key, "inactive", intent);
    }
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    for (const entry of this.plugins.values()) {
      entry.generation += 1;
    }
    const starting = [...this.starting.values()];
    this.starting.clear();
    for (const key of [...this.restartTimers.keys()]) {
      this.clearRestartTimer(key);
    }
    const keys = [...this.workers.keys()];
    await Promise.allSettled([...keys.map((key) => this.stopPlugin(key, "appQuit")), ...starting]);
    this.unsubscribeInstaller?.();
  }

  private getMissingCapabilities(entry: RegisteredExternalPlugin): PluginCapabilityKind[] {
    const missing: PluginCapabilityKind[] = [];
    for (const cap of entry.declaredCapabilities) {
      if (!entry.grantedCapabilities.has(cap)) {
        missing.push(cap);
      }
    }
    return missing;
  }

  private async spawnValidatedWorker(
    entry: RegisteredExternalPlugin,
    resetRestarts: boolean,
  ): Promise<PluginWorkerHandle> {
    const spawnGeneration = entry.generation;
    const env = buildExternalWorkerEnv(this.options.baseEnv ?? process.env, {
      pluginKey: entry.key,
      dataDir: entry.dataDir,
    });

    let handle: PluginWorkerHandle;
    try {
      handle = await this.options.spawnWorker({
        pluginKey: entry.key,
        manifest: entry.manifest,
        rootDir: entry.rootDir,
        entryPath: entry.entryPath,
        dataDir: entry.dataDir,
        env,
        executeHostCall: (method, params, signal) =>
          this.authorizeAndExecuteHostCall(entry, spawnGeneration, method, params, signal),
      });
    } catch (error) {
      throw new ExternalPluginHostError(
        "WORKER_START_FAILED",
        `failed to start external plugin "${entry.key}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const invalidated =
      this.disposed ||
      this.plugins.get(entry.key) !== entry ||
      !entry.enabled ||
      entry.generation !== spawnGeneration ||
      this.getMissingCapabilities(entry).length > 0;
    if (invalidated) {
      try {
        await handle.dispose("disable");
      } catch {
        handle.kill();
      }
      throw new ExternalPluginHostError(
        "PLUGIN_DISABLED",
        `external plugin "${entry.key}" was disabled or superseded while starting`,
      );
    }

    const slot: ActiveWorkerSlot = { handle, activeRequests: 0, stopping: false };
    this.workers.set(entry.key, slot);
    this.supervisor.markRunning(entry.key, { resetRestarts });
    this.emitState(entry.key, "running");

    handle.onExit((code, signal) => {
      if (this.workers.get(entry.key) === slot) {
        this.workers.delete(entry.key);
      }
      this.clearIdleTimer(slot);
      if (slot.stopping || this.disposed || this.plugins.get(entry.key) !== entry || entry.generation !== spawnGeneration || !entry.enabled) return;

      const crashed = code !== 0 || signal !== null;
      this.handleUnexpectedExit(entry, crashed, `exit code=${String(code)} signal=${String(signal)}`);
    });

    this.scheduleIdleShutdown(entry.key, slot);
    return handle;
  }

  private handleUnexpectedExit(entry: RegisteredExternalPlugin, crashed: boolean, reason: string): void {
    const decision = this.supervisor.markExited(entry.key, { crashed });
    if (!decision.restart) {
      this.emitState(entry.key, decision.state, reason);
      return;
    }

    const scheduledGeneration = entry.generation;
    this.emitState(entry.key, "restarting", `${reason}; retry #${decision.attempt} in ${decision.delayMs}ms`);
    this.clearRestartTimer(entry.key);
    const timer = setTimeout(() => {
      this.restartTimers.delete(entry.key);
      if (
        this.disposed ||
        !entry.enabled ||
        this.plugins.get(entry.key) !== entry ||
        entry.generation !== scheduledGeneration ||
        this.getMissingCapabilities(entry).length > 0
      ) {
        this.supervisor.markExited(entry.key, { crashed: false });
        this.emitState(entry.key, "inactive");
        return;
      }
      void this.startWorker(entry.key, false).catch((error) => {
        if (this.plugins.get(entry.key) !== entry
          || (error instanceof ExternalPluginHostError && error.code === "PLUGIN_DISABLED")) {
          return;
        }
        const msg = error instanceof Error ? error.message : String(error);
        this.handleUnexpectedExit(entry, true, msg);
      });
    }, decision.delayMs);
    this.restartTimers.set(entry.key, timer);
  }

  private async authorizeAndExecuteHostCall(
    entry: RegisteredExternalPlugin,
    spawnGeneration: number,
    method: string,
    params: unknown,
    signal: AbortSignal,
  ): Promise<PluginHostCallOutcome> {
    if (
      this.disposed ||
      this.plugins.get(entry.key) !== entry ||
      !entry.enabled ||
      entry.generation !== spawnGeneration
    ) {
      return {
        ok: false,
        code: "not_permitted",
        error: `external plugin "${entry.key}" is disabled`,
      };
    }

    const spec = entry.installed ? getPluginHostMethodSpec(method) : undefined;
    if (spec && !spec.surfaces.includes("worker")) {
      return { ok: false, code: "not_permitted", error: `Host method "${method}" is unavailable to workers` };
    }
    const requiredCapability = spec ? spec.capability : this.options.resolveRequiredCapability
      ? this.options.resolveRequiredCapability(method)
      : (Object.hasOwn(DEFAULT_HOST_METHOD_CAPABILITIES, method) ? DEFAULT_HOST_METHOD_CAPABILITIES[method] : null);

    if (!requiredCapability && !spec) {
      return {
        ok: false,
        code: "unknown_method",
        error: `host method "${method}" is not permitted for external plugins`,
      };
    }

    if (requiredCapability && (!entry.declaredCapabilities.has(requiredCapability) || !entry.grantedCapabilities.has(requiredCapability))) {
      return {
        ok: false,
        code: "capability_denied",
        error: `external plugin "${entry.key}" does not have granted capability "${requiredCapability}"`,
      };
    }

    if (entry.installed && requiredCapability === "remote:read") {
      return this.executeScopedFileCall(entry, method, params);
    }

    if (spec && !spec.params.safeParse(params).success) {
      return { ok: false, code: "invalid_params", error: `Invalid host method parameters: ${method}` };
    }

    if (!this.options.executeHostCall) {
      return {
        ok: false,
        code: "unavailable",
        error: "host call executor is not configured",
      };
    }

    return await this.options.executeHostCall(entry.key, method, params, signal);
  }

  private async executeScopedFileCall(entry: RegisteredExternalPlugin, method: string, params: unknown): Promise<PluginHostCallOutcome> {
    const service = this.options.remoteFiles;
    if (!service) return { ok: false, code: "unavailable", error: "Scoped host file access is not configured" };
    const globs = entry.manifest.capabilities.flatMap((capability) => capability.kind === "remote:read" ? capability.paths : []);
    try {
      if (method === "remote.list") {
        return { ok: true, value: await service.list(globs, PLUGIN_HOST_METHODS[method].params.parse(params)) };
      }
      if (method === "remote.readFile") {
        return { ok: true, value: await service.readFile(globs, PLUGIN_HOST_METHODS[method].params.parse(params)) };
      }
      return { ok: false, code: "not_permitted", error: "This method is unavailable to installed plugins" };
    } catch (error) {
      return error instanceof PluginCallError
        ? { ok: false, code: error.code, error: error.message }
        : { ok: false, code: "invalid_params", error: "Invalid host file request" };
    }
  }

  private scheduleIdleShutdown(key: string, slot: ActiveWorkerSlot): void {
    const entry = this.plugins.get(key);
    if (!entry || this.workers.get(key) !== slot || slot.stopping || slot.activeRequests !== 0) return;
    const idleMs = entry.manifest.idleShutdownMs;
    if (!idleMs || idleMs <= 0) return;

    this.clearIdleTimer(slot);
    slot.idleTimer = setTimeout(() => {
      if (this.workers.get(key) === slot && !slot.stopping && slot.activeRequests === 0) {
        void this.stopPlugin(key, "idle");
      }
    }, idleMs);
  }

  private clearIdleTimer(slot: ActiveWorkerSlot): void {
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = undefined;
    }
  }

  private clearRestartTimer(key: string): void {
    const timer = this.restartTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.restartTimers.delete(key);
    }
  }

  private emitState(pluginKey: string, state: PluginRunState, reason?: string): void {
    this.options.onStateChange?.({
      pluginKey,
      state,
      ...(reason ? { reason } : {}),
    });
  }
}
