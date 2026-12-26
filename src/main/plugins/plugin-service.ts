/*
 * The service and its host-call chokepoint follow Orca (https://github.com/stablyai/orca) 0f25432f:
 * src/main/plugins/plugin-service.ts (discovery, then workers), src/main/plugins/workers/
 * plugin-worker-manager.ts and worker-supervision/plugin-worker-restart-loop.ts (one supervised worker
 * per plugin, resident when it must be), and src/main/plugins/workers/host-api/plugin-host-methods.ts
 * (every host call, from a worker or a panel, goes gate → strict params → handler → result check).
 * Third-party workers require installation consent and an OS sandbox.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { redactSecrets } from "../../shared/secret-policy";
import { createMcpWriteAllowance, remoteKnowledgeWriteTools, type CompleteRequest, type McpHostStatus, type ModelStatus } from "../../../plugins/knowledge/src/host-api";
import type { PluginCapabilityKind } from "../../shared/plugins/plugin-capabilities";
import { createPanelMessageBudget, messageBytes, type PanelMessageBudget } from "../../shared/plugins/plugin-frames";
import {
  gatePluginHostCall,
  PLUGIN_PANEL_POST_MAX_BYTES,
  PLUGIN_PANEL_POST_RATE_LIMIT,
  PLUGIN_PANEL_REQUEST_INPUT_MAX_BYTES,
  PLUGIN_PANEL_RESULT_MAX_BYTES,
  type PluginHostMethod,
} from "../../shared/plugins/plugin-host-methods";
import type { PluginPanelPush, PluginSummary, PluginWorkerState } from "../../shared/plugins/plugin-ipc";
import {
  pluginNeedsEagerStart,
  pluginRestartsOnCrash,
  resolvePluginSettings,
  validPluginSettingValue,
  type PluginManifest,
  type PluginMcpTool,
} from "../../shared/plugins/plugin-manifest";
import {
  estimatePluginPayloadBytes,
  normalizePluginErrorCode,
  PluginCallError,
  pluginMcpCallerSchema,
  pluginWorkerIdleExitSchema,
  PLUGIN_WORKER_COMMAND_TIMEOUT_MS,
  PLUGIN_WORKER_MCP_TIMEOUT_MS,
  WORKER_METHODS,
  type PluginErrorCode,
  type PluginHostCallOutcome,
  type PluginMcpCaller,
  type PluginSurface,
  type PluginWorkerPanelPost,
} from "../../shared/plugins/plugin-protocol";
import { discoverThirdPartyPlugins, type DiscoveredPlugin } from "./plugin-discovery";
import type { PluginFileAccess } from "./plugin-file-access";
import { isRecord, JsonFile } from "./plugin-json-file";
import { PluginRemoteService } from "./plugin-remote-service";
import { PluginScheduler, type PluginScheduleTarget } from "./plugin-scheduler";
import { PluginKvStore } from "./plugin-storage";
import { PluginSupervisor } from "./plugin-supervisor";
import { MAX_WORKER_BYTES, MAX_WORKER_CALLS } from "./plugin-worker-outbox";
import { startPluginWorker, workerStopReason, type PluginWorkerHandle, type PluginWorkerStopIntent, type StartPluginWorkerOptions } from "./plugin-worker-process";

const mcpRequest = new AsyncLocalStorage<{ caller: PluginMcpCaller; signal: AbortSignal }>();

/** Carries cancellation through the Hub's four-argument MCP adapter. */
export function withPluginMcpSignal<T>(caller: PluginMcpCaller, signal: AbortSignal, call: () => T): T {
  return mcpRequest.run({ caller, signal }, call);
}

export interface PluginHostInfo {
  hostId: string;
  name: string;
  kind: "local" | "ssh";
  connected: boolean;
  lastConnectedAt?: number;
}

/** What the plugin host methods run on; main wires these to Moshi's services. */
export interface PluginHostServices {
  hosts(): Promise<PluginHostInfo[]>;
  /** File reads on a host; rejects for a host Moshi does not know. */
  fileAccess(hostId: string): Promise<PluginFileAccess>;
  agentSessions(request: { hostId?: string; sinceMs?: number }): Promise<unknown[]>;
  secrets: {
    get(pluginKey: string, key: string): Promise<string | null>;
    set(pluginKey: string, key: string, value: string): Promise<void>;
    delete(pluginKey: string, key: string): Promise<void>;
  };
  complete(request: CompleteRequest, signal: AbortSignal, pluginKey: string): Promise<string>;
  modelStatus?(pluginKey: string): ModelStatus | undefined | Promise<ModelStatus | undefined>;
  mcpStatus?(): Omit<McpHostStatus, "scope"> | undefined;
  notify(title: string, body?: string): void;
  openExternal(url: string): Promise<void>;
}

export interface PluginServiceOptions {
  discover(): Promise<DiscoveredPlugin[]>;
  /** Defaults to third-party-plugins beside stateFile, under userData. */
  thirdPartyPluginsDir?: string;
  /** Enabled flags and setting values (Moshi's own file, not the plugin's). */
  stateFile: string;
  /** Per plugin: its small key-value store. */
  stateDirectory: string;
  /** Per plugin: the data directory it owns (DESIGN §8.2: `<userData>/plugins/<id>`). */
  dataDirectory(manifest: PluginManifest): string;
  scheduleFile: string;
  services: PluginHostServices;
  startWorker?: (options: StartPluginWorkerOptions) => Promise<PluginWorkerHandle>;
  supervisor?: PluginSupervisor;
  /** A crashed worker that ran this long without crashing starts over with a fresh restart budget. */
  stableAfterMs?: number;
  onChange?(summaries: PluginSummary[]): void;
  onPanelPost?(push: PluginPanelPush): void;
  /** Panels of the plugin must close (disabled, or its worker reset). */
  onPanelsClosed?(pluginKey: string): void;
  log?(pluginKey: string, level: "info" | "warn" | "error", message: string): void;
  now?(): number;
  schedulerTickMs?: number;
}

interface LoadedPlugin extends DiscoveredPlugin {
  manifest: PluginManifest;
  entryPath: string;
}

interface WorkerSlot {
  handle?: PluginWorkerHandle;
  kv?: PluginKvStore;
  starting?: Promise<PluginWorkerHandle>;
  exiting?: Promise<void>;
  closing?: PluginWorkerHandle;
  exitIntent?: PluginWorkerStopIntent | "reenable";
  calls: AbortController;
  inFlightCalls: number;
  inFlightBytes: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  lastPanelCall?: number;
  state: PluginWorkerState;
  error?: string;
  restartTimer?: ReturnType<typeof setTimeout>;
  readyAt?: number;
  /** Bumped by every deliberate stop, so an exit from before it is not taken for a crash. */
  generation: number;
}

interface PanelSession {
  pluginKey: string;
  panelId: string;
  owner: number;
  lastGesture: number;
}

type StoredState = { enabled: Record<string, boolean>; settings: Record<string, Record<string, unknown>> };

const MAX_PANEL_SESSIONS = 64;
const MCP_RESULT_MAX_CHARS = 512 * 1024;
const KNOWLEDGE_PLUGIN_KEY = "moshi.knowledge";

export class PluginService {
  private plugins: DiscoveredPlugin[] = [];
  private bundledPlugins: DiscoveredPlugin[] = [];
  private refreshes: Promise<void> = Promise.resolve();
  private readonly slots = new Map<string, WorkerSlot>();
  private readonly badges = new Map<string, number>();
  private readonly postBudgets = new Map<string, PanelMessageBudget>();
  private readonly panelSessions = new Map<string, PanelSession>();
  private readonly state: JsonFile<StoredState>;
  private readonly supervisor: PluginSupervisor;
  private readonly remote: PluginRemoteService;
  // The worker can exit when idle. The Hub retains the allowance across worker lifetimes.
  private readonly useMcpWriteAllowance = createMcpWriteAllowance(undefined, () => this.now());
  readonly scheduler: PluginScheduler;
  private stopped = false;

  constructor(private readonly options: PluginServiceOptions) {
    this.state = new JsonFile<StoredState>(options.stateFile, () => ({ enabled: {}, settings: {} }), (value) => isRecord(value)
      ? { enabled: isRecord(value.enabled) ? value.enabled as Record<string, boolean> : {}, settings: isRecord(value.settings) ? value.settings as StoredState["settings"] : {} }
      : undefined);
    this.supervisor = options.supervisor ?? new PluginSupervisor();
    this.remote = new PluginRemoteService((hostId) => options.services.fileAccess(hostId));
    this.scheduler = new PluginScheduler({
      file: options.scheduleFile,
      targets: () => this.scheduleTargets(),
      dispatch: async (target, run) => {
        await this.invokeCommand(target.pluginKey, target.schedule.command, { scheduleId: target.schedule.id, runKey: run.runKey, scheduledAt: run.scheduledAt, attempt: run.attempt });
      },
      onChange: () => this.changed(),
      ...(options.schedulerTickMs ? { tickMs: options.schedulerTickMs } : {}),
    });
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** Discovers plugins and starts enabled resident workers and schedules. */
  async start(): Promise<void> {
    await this.queueRefresh(async () => {
      const [bundled] = await Promise.all([this.options.discover(), this.scheduler.load()]);
      this.bundledPlugins = bundled;
      await this.refreshInstalledPlugins();
    });
    if (this.stopped) return;
    this.scheduler.start();
  }

  refreshThirdPartyPlugins(): Promise<void> {
    return this.queueRefresh(() => this.refreshInstalledPlugins());
  }

  private queueRefresh(refresh: () => Promise<void>): Promise<void> {
    const next = this.refreshes.then(refresh);
    this.refreshes = next.catch(() => undefined);
    return next;
  }

  private async refreshInstalledPlugins(): Promise<void> {
    if (this.stopped) return;
    const directory = this.options.thirdPartyPluginsDir ?? join(dirname(this.options.stateFile), "third-party-plugins");
    const installed = await discoverThirdPartyPlugins(directory);
    if (this.stopped) return;
    const seen = new Set(this.bundledPlugins.map(({ key }) => key));
    const next = [...this.bundledPlugins];
    for (const plugin of installed) {
      const error = plugin.error ?? (seen.has(plugin.key) ? "另一个插件已经使用这个标识" : undefined);
      if (error) {
        if (this.options.log) this.log(plugin.key, "warn", error);
        else console.warn(`[plugin:${plugin.key}] ${error}`);
        continue;
      }
      seen.add(plugin.key);
      next.push(plugin);
    }

    const replacements = new Map(next.map((plugin) => [plugin.key, plugin]));
    const departed = this.plugins.filter((plugin) => plugin.thirdParty && !isDeepStrictEqual(plugin, replacements.get(plugin.key)));
    // Withdraw old grants and panel tokens before awaiting any worker exits.
    const departedKeys = new Set(departed.map(({ key }) => key));
    this.plugins = this.plugins.filter(({ key }) => !departedKeys.has(key));
    await Promise.all(departed.map(async ({ key }) => {
      this.closePanels(key);
      this.badges.delete(key);
      this.postBudgets.delete(key);
      await this.stopWorker(key, "reload");
      this.slots.delete(key);
      this.supervisor.reset(key);
    }));
    if (this.stopped) return;
    const present = new Set(this.plugins.map(({ key }) => key));
    this.plugins = next;
    for (const plugin of this.loaded()) {
      if (!present.has(plugin.key) && this.enabled(plugin.key) && pluginNeedsEagerStart(plugin.manifest)) {
        void this.ensureWorker(plugin.key).catch(() => undefined);
      }
    }
    this.changed();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.scheduler.stop();
    await Promise.all([...this.slots.keys()].map((key) => this.stopWorker(key, "appQuit")));
    await this.scheduler.settled();
  }

  // ---- What the settings page and the sidebar show ----

  list(): PluginSummary[] {
    return this.plugins.map((plugin) => this.summary(plugin));
  }

  /** The same live discovery entries used to resolve worker actions. */
  bundledWorkerSummaries(): Array<PluginSummary & { hasWorker: boolean }> {
    const seen = new Set<string>();
    return this.plugins.flatMap((plugin) => {
      if (plugin.thirdParty || !plugin.manifest || plugin.error || seen.has(plugin.key)) return [];
      seen.add(plugin.key);
      return [{ ...this.summary(plugin), hasWorker: plugin.entryPath !== undefined }];
    });
  }

  setEnabled(key: string, enabled: boolean): PluginSummary[] {
    const plugin = this.plugins.find((candidate) => candidate.key === key);
    if (!plugin) throw new Error("没有这个插件");
    const wasEnabled = this.enabled(key);
    this.state.update((state) => ({ ...state, enabled: { ...state.enabled, [key]: enabled } }));
    if (!enabled) {
      this.badges.delete(key);
      this.closePanels(key);
      void this.stopWorker(key, "disable");
    } else if (!wasEnabled && plugin.manifest && plugin.entryPath && !plugin.error) {
      // Turning a plugin on again also clears a worker that had crashed for good.
      this.supervisor.reset(key);
      const slot = this.slot(key);
      if (slot.exitIntent === "disable") slot.exitIntent = "reenable";
      slot.state = "stopped";
      slot.error = undefined;
      if (pluginNeedsEagerStart(plugin.manifest)) void this.ensureWorker(key).catch(() => undefined);
    }
    this.changed();
    return this.list();
  }

  /** The 重启 button: clears the crash history of an errored (or any) worker and starts it again. */
  async resetWorker(key: string): Promise<PluginSummary[]> {
    this.require(key);
    const exiting = this.stopWorker(key, "reload");
    this.supervisor.reset(key);
    const slot = this.slot(key);
    slot.error = undefined;
    slot.state = "stopped";
    if (this.enabled(key)) await this.ensureWorker(key).catch(() => undefined);
    await exiting;
    this.changed();
    return this.list();
  }

  saveSettings(key: string, values: unknown): PluginSummary[] {
    const plugin = this.require(key);
    if (!isRecord(values)) throw new Error("设置无效");
    const declared = new Map(plugin.manifest.contributes.settings.map((setting) => [setting.key, setting]));
    const next: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(values)) {
      const setting = declared.get(name);
      if (!setting) throw new Error(`没有这个设置项：${name}`);
      if (!validPluginSettingValue(setting, value)) throw new Error(`「${setting.title}」的值无效`);
      next[name] = value;
    }
    this.state.update((state) => ({ ...state, settings: { ...state.settings, [key]: { ...state.settings[key], ...next } } }));
    this.changed();
    if (key === KNOWLEDGE_PLUGIN_KEY) this.notifyKnowledgeStatusChanged();
    return this.list();
  }

  // ---- Calls into a worker ----

  async invokeCommand(key: string, commandId: string, args?: Record<string, unknown>): Promise<unknown> {
    const plugin = this.require(key);
    if (!plugin.manifest.contributes.commands.some((command) => command.id === commandId)) throw new PluginCallError("unknown_method", `插件没有声明命令 ${commandId}`);
    return this.requestWorker(plugin, WORKER_METHODS.invokeCommand, { commandId, ...(args ? { args } : {}) }, PLUGIN_WORKER_COMMAND_TIMEOUT_MS, `command ${commandId}`);
  }

  /** The enabled plugins' MCP tools, for MoshiMcpServer to register on each server it builds. */
  mcpTools(): Array<{ pluginKey: string; tool: PluginMcpTool }> {
    return this.loaded().filter((plugin) => this.enabled(plugin.key) && this.granted(plugin).includes("mcp:provide"))
      .flatMap((plugin) => plugin.manifest.contributes.mcpTools.map((tool) => ({ pluginKey: plugin.key, tool })));
  }

  async callMcpTool(key: string, tool: string, args: Record<string, unknown>, caller: PluginMcpCaller, signal?: AbortSignal): Promise<{ text: string; isError?: boolean }> {
    const parsed = pluginMcpCallerSchema.safeParse(caller);
    if (!parsed.success) throw new PluginCallError("not_permitted", "MCP 调用方身份无效");
    const plugin = this.require(key);
    const contribution = plugin.manifest.contributes.mcpTools.find((candidate) => candidate.name === tool);
    if (!this.granted(plugin).includes("mcp:provide") || !contribution) {
      throw new PluginCallError("not_permitted", `插件没有提供工具 ${tool}`);
    }
    if (parsed.data.scope === "kb-remote" && contribution.remote !== "write" && !(contribution.remote === "read" && contribution.readOnly)) {
      throw new PluginCallError("not_permitted", `插件没有向远程主机公开工具 ${tool}`);
    }
    const context = mcpRequest.getStore();
    const requestSignal = signal ?? (context?.caller === caller ? context.signal : undefined);
    if (!requestSignal?.aborted && key === KNOWLEDGE_PLUGIN_KEY && caller.scope === "kb-remote" && caller.hostId &&
        remoteKnowledgeWriteTools.has(tool) && !this.useMcpWriteAllowance(caller.hostId, tool)) {
      throw new PluginCallError("rate_limited", "已达到远程工具每小时写入上限");
    }
    const result = await this.requestWorker(plugin, WORKER_METHODS.mcpCall, { tool, args, caller: parsed.data }, PLUGIN_WORKER_MCP_TIMEOUT_MS, `tool ${tool}`, requestSignal);
    if (!isRecord(result) || typeof result.text !== "string" || (result.isError !== undefined && typeof result.isError !== "boolean")) {
      throw new PluginCallError("action_failed", "插件返回的结果无效");
    }
    const text = result.text.length > MCP_RESULT_MAX_CHARS ? `${result.text.slice(0, MCP_RESULT_MAX_CHARS)}\n…（已截断）` : result.text;
    return { text, ...(result.isError ? { isError: true } : {}) };
  }

  // ---- Panels ----

  /** A token for one open panel of an enabled plugin, owned by the window that asked. */
  openPanel(key: string, panelId: string, owner: number): string {
    const plugin = this.require(key);
    if (!this.enabled(key)) throw new PluginCallError("unavailable", "插件已停用");
    if (!plugin.manifest.contributes.panels.some((panel) => panel.id === panelId)) throw new Error("没有这个面板");
    if (this.panelSessions.size >= MAX_PANEL_SESSIONS) {
      // The oldest goes; a panel that still uses it gets refused and reloads.
      this.panelSessions.delete(this.panelSessions.keys().next().value!);
    }
    const token = randomBytes(24).toString("base64url");
    this.panelSessions.set(token, { pluginKey: key, panelId, owner, lastGesture: 0 });
    return token;
  }

  panelEntry(key: string, panelId: string): { root: string; entry: string } {
    const plugin = this.require(key);
    const panel = plugin.manifest.contributes.panels.find((candidate) => candidate.id === panelId);
    if (!panel) throw new Error("没有这个面板");
    return { root: plugin.root, entry: panel.entry };
  }

  closePanel(token: string): void {
    this.panelSessions.delete(token);
  }

  notifyKnowledgeStatusChanged(): void {
    if ([...this.panelSessions.values()].some((panel) => panel.pluginKey === KNOWLEDGE_PLUGIN_KEY)) {
      this.options.onPanelPost?.({ pluginKey: KNOWLEDGE_PLUGIN_KEY, event: "status.changed", payload: undefined });
    }
  }

  /** The window reloaded or closed: its panels' tokens stop working. */
  forgetPanelOwner(owner: number): void {
    for (const [token, panel] of this.panelSessions) if (panel.owner === owner) this.panelSessions.delete(token);
  }

  /** A host call from a panel. The frame never names its plugin: the token does. */
  async panelCall(token: string, method: string, params: unknown, gesture: number, owner: number): Promise<PluginHostCallOutcome> {
    const panel = this.panelSessions.get(token);
    if (!panel || panel.owner !== owner) return { ok: false, code: "not_permitted", error: "面板已失效，请重新打开" };
    const slot = this.slot(panel.pluginKey);
    slot.lastPanelCall = this.now();
    this.scheduleIdleCheck(this.require(panel.pluginKey), slot);
    return this.executeHostCall(panel.pluginKey, "panel", method, params, new AbortController().signal, { panel, gesture });
  }

  /** The plugin's own enabled frame key → its folder, for serving panel files. */
  enabledRoot(key: string): string | undefined {
    const plugin = this.loaded().find((candidate) => candidate.key === key);
    return plugin && this.enabled(key) ? plugin.root : undefined;
  }

  enabledKeys(): string[] {
    return this.loaded().filter((plugin) => this.enabled(plugin.key)).map((plugin) => plugin.key);
  }

  // ---- The chokepoint ----

  /**
   * Every host call: the gate (method known, surface allowed, plugin enabled, capability declared),
   * strict params, the handler, then the result checked against the spec. Failures become outcomes
   * with a wire code; nothing thrown here reaches the caller as an exception.
   */
  async executeHostCall(key: string, surface: PluginSurface, method: string, params: unknown, signal: AbortSignal, context?: { panel?: PanelSession; gesture?: number }): Promise<PluginHostCallOutcome> {
    const plugin = this.loaded().find((candidate) => candidate.key === key);
    const decision = gatePluginHostCall({ grantedCapabilities: plugin && this.enabled(key) && !this.stopped ? this.granted(plugin) : null, surface }, method);
    if (!decision.granted) return { ok: false, code: decision.code, error: decision.error };
    const parsed = decision.spec.params.safeParse(params);
    if (!parsed.success) {
      return { ok: false, code: "invalid_params", error: parsed.error.issues.slice(0, 3).map((issue) => `${issue.path.join(".") || "params"}: ${issue.message}`).join("; ") };
    }
    if (signal.aborted) return { ok: false, code: "cancelled", error: "cancelled" };
    try {
      const value = await this.handle(plugin!, method as PluginHostMethod, (parsed.data ?? {}) as Record<string, unknown>, signal, context);
      const checked = decision.spec.result.safeParse(value);
      if (!checked.success) {
        this.log(key, "error", `host method ${method} produced an invalid result: ${checked.error.issues[0]?.message ?? ""}`);
        return { ok: false, code: "action_failed", error: "宿主返回的结果无效" };
      }
      return { ok: true, value: checked.data };
    } catch (error) {
      if (method === "model.status" || method === "mcp.status") {
        return { ok: false, code: "unavailable", error: method === "model.status" ? "插件模型状态不可用" : "MCP 状态不可用" };
      }
      const code: PluginErrorCode = error instanceof PluginCallError ? error.code
        : normalizePluginErrorCode(typeof error === "object" && error !== null && "code" in error ? (error as { code: unknown }).code : undefined);
      return {
        ok: false, code, error: error instanceof Error ? error.message : String(error),
        ...(error instanceof PluginCallError && error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
      };
    }
  }

  private async handle(plugin: LoadedPlugin, method: PluginHostMethod, params: Record<string, unknown>, signal: AbortSignal, context?: { panel?: PanelSession; gesture?: number }): Promise<unknown> {
    const { services } = this.options;
    const key = plugin.key;
    const globs = plugin.manifest.capabilities.flatMap((capability) => capability.kind === "remote:read" ? capability.paths : []);
    switch (method) {
      case "hosts.list": return services.hosts();
      case "remote.list": return this.remote.list(globs, params as never);
      case "remote.readFile": return this.remote.readFile(globs, params as never);
      case "remote.readWrittenFile": return this.remote.readWrittenFile(globs, params as never);
      case "agents.listSessions": return services.agentSessions(params as never);
      case "storage.dataDir": return this.dataDirectory(plugin);
      case "storage.get": return this.store(key).get(params.key as string);
      case "storage.set": return this.store(key).set(params.key as string, params.value);
      case "secrets.get": return (await services.secrets.get(key, params.key as string)) ?? undefined;
      case "secrets.set": await services.secrets.set(key, params.key as string, params.value as string); return undefined;
      case "secrets.delete": await services.secrets.delete(key, params.key as string); return undefined;
      case "settings.get": return this.settings(plugin);
      case "model.complete": return services.complete(params as unknown as CompleteRequest, signal, key);
      case "model.status": {
        const status = await services.modelStatus?.(key);
        if (status === undefined) throw new Error("model status is unavailable");
        return status;
      }
      case "mcp.status": {
        const status = services.mcpStatus?.();
        const mayWrite = status?.mayWrite ?? false;
        return { running: status?.running ?? false, configured: status?.configured ?? false, mayWrite, scope: mayWrite ? "read-write" : "read-only" };
      }
      case "notifications.show": services.notify(`${plugin.manifest.name}：${params.title as string}`, params.body as string | undefined); return undefined;
      case "badge.set": {
        const count = params.count as number;
        if ((this.badges.get(key) ?? 0) !== count) { this.badges.set(key, count); this.changed(); }
        return undefined;
      }
      case "plugin.request": return this.panelRequest(plugin, params, signal);
      case "shell.openSettings":
      case "shell.openExternal": {
        const panel = context?.panel;
        const gesture = context?.gesture ?? 0;
        // A gesture can authorize either action, once.
        if (!panel || !Number.isSafeInteger(gesture) || gesture <= panel.lastGesture) {
          throw new PluginCallError("not_permitted", method === "shell.openSettings" ? "只能在点击之后打开设置" : "只能在点击之后打开网页");
        }
        panel.lastGesture = gesture;
        if (method === "shell.openSettings") return undefined;
        const url = new URL(params.url as string);
        if (url.protocol !== "https:" && url.protocol !== "http:") throw new PluginCallError("not_permitted", "只能打开 http(s) 网页");
        await services.openExternal(url.href);
        return undefined;
      }
    }
  }

  private async panelRequest(plugin: LoadedPlugin, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    if (messageBytes(params.input, PLUGIN_PANEL_REQUEST_INPUT_MAX_BYTES) > PLUGIN_PANEL_REQUEST_INPUT_MAX_BYTES) throw new PluginCallError("too_large", "请求内容超过 64 KiB");
    const result = await this.requestWorker(plugin, WORKER_METHODS.panelRequest, { name: params.name, input: params.input }, (params.timeoutMs as number | undefined) ?? 30_000, `panel request ${params.name as string}`, signal);
    if (messageBytes(result, PLUGIN_PANEL_RESULT_MAX_BYTES, { maxNodes: 200_000, maxDepth: 100 }) > PLUGIN_PANEL_RESULT_MAX_BYTES) throw new PluginCallError("too_large", "回答超过 1 MiB");
    return result;
  }

  private onPanelPost(key: string, post: PluginWorkerPanelPost): void {
    let budget = this.postBudgets.get(key);
    if (!budget) {
      budget = createPanelMessageBudget({ maxBytes: PLUGIN_PANEL_POST_MAX_BYTES, ...PLUGIN_PANEL_POST_RATE_LIMIT });
      this.postBudgets.set(key, budget);
    }
    const refused = budget.admit(this.now(), messageBytes(post.payload, PLUGIN_PANEL_POST_MAX_BYTES));
    if (refused) { this.log(key, "warn", `panel post ${post.event} refused: ${refused}`); return; }
    this.options.onPanelPost?.({ pluginKey: key, event: post.event, payload: post.payload });
  }

  // ---- Workers ----

  /** The running worker, started if needed; refuses a disabled plugin and an errored worker. */
  private async requestWorker(plugin: LoadedPlugin, method: string, params: unknown, timeoutMs: number, label: string, signal?: AbortSignal): Promise<unknown> {
    const slot = this.slot(plugin.key);
    if (slot.exitIntent && slot.exitIntent !== "idle" && slot.exitIntent !== "reenable") {
      throw new PluginCallError("unavailable", workerStopReason(slot.exitIntent));
    }
    if (signal?.aborted) throw new PluginCallError("cancelled", `${label} was cancelled`);
    // A cold start or an idle drain can stall before the worker's IPC limits apply.
    if (slot.inFlightCalls >= MAX_WORKER_CALLS) throw new PluginCallError("rate_limited", "插件请求积压过多");
    const bytes = estimatePluginPayloadBytes(params, MAX_WORKER_BYTES);
    if (bytes > MAX_WORKER_BYTES) throw new PluginCallError("too_large", "插件请求过大");
    if (slot.inFlightBytes + bytes > MAX_WORKER_BYTES) throw new PluginCallError("rate_limited", "插件请求积压过多");
    const lifecycle = slot.calls.signal;
    const requestSignal = signal ? AbortSignal.any([signal, lifecycle]) : lifecycle;
    slot.inFlightBytes += bytes;
    slot.inFlightCalls += 1;
    this.cancelIdleCheck(slot);
    let onAbort: (() => void) | undefined;
    try {
      const stopped = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(lifecycle.aborted ? lifecycle.reason : new PluginCallError("cancelled", `${label} was cancelled`));
        requestSignal.addEventListener("abort", onAbort, { once: true });
      });
      // Don't retain a cancelled request's payload in a continuation of a slow launch.
      const worker = await Promise.race([stopped, this.launch(plugin, slot, lifecycle)]);
      if (lifecycle.aborted) throw lifecycle.reason;
      if (requestSignal.aborted) throw new PluginCallError("cancelled", `${label} was cancelled`);
      // A scheduled command starts its timeout after an idle drain and a fresh ready.
      return await Promise.race([stopped, worker.request(method, params, timeoutMs, label, requestSignal)]);
    } finally {
      if (onAbort) requestSignal.removeEventListener("abort", onAbort);
      slot.inFlightBytes -= bytes;
      slot.inFlightCalls -= 1;
      this.scheduleIdleCheck(plugin, slot);
    }
  }

  ensureWorker(key: string): Promise<PluginWorkerHandle> {
    const slot = this.slot(key);
    return this.launch(this.require(key), slot, slot.calls.signal);
  }

  private async launch(plugin: LoadedPlugin, slot: WorkerSlot, lifecycle: AbortSignal): Promise<PluginWorkerHandle> {
    await slot.exiting;
    while (slot.exiting) await slot.exiting;
    lifecycle.throwIfAborted();
    const key = plugin.key;
    if (this.stopped) throw new PluginCallError("unavailable", workerStopReason("appQuit"));
    if (!this.enabled(key)) throw new PluginCallError("unavailable", workerStopReason("disable"));
    if (slot.handle) return slot.handle;
    if (slot.starting) return slot.starting;
    if (slot.state === "errored") throw new PluginCallError("unavailable", "插件后台程序多次崩溃，已停止；请在 设置 → 插件 里重启");
    if (slot.restartTimer) throw new PluginCallError("unavailable", "插件后台程序崩溃后正在等待重试");
    const fresh = this.supervisor.getState(key) === "inactive";
    const generation = slot.generation;
    slot.state = "starting";
    const start = this.options.startWorker ?? startPluginWorker;
    const starting = (async () => {
      const dataDir = this.dataDirectory(plugin);
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      lifecycle.throwIfAborted();
      return start({
        pluginId: key,
        entryPath: plugin.entryPath,
        cwd: dataDir,
        dataDir,
        ...(plugin.thirdParty ? { sandbox: { pluginRoot: plugin.root } } : {}),
        startupSignal: lifecycle,
        executeHostCall: (method, params, signal) => this.executeHostCall(key, "worker", method, params, AbortSignal.any([signal, lifecycle])),
        onPanelPost: (post) => { if (!lifecycle.aborted) this.onPanelPost(key, post); },
        log: (level, message) => this.log(key, level, message),
      });
    })();
    const opening = starting.then(async (handle) => {
      if (slot.generation !== generation || this.stopped || !this.enabled(key)) {
        slot.closing = handle;
        await handle.dispose(slot.exitIntent === "reenable" ? "disable" : slot.exitIntent);
        lifecycle.throwIfAborted();
        throw new PluginCallError("unavailable", "插件后台程序已停止");
      }
      slot.handle = handle;
      slot.state = "running";
      slot.error = undefined;
      slot.readyAt = this.now();
      this.supervisor.markRunning(key, { resetRestarts: fresh });
      handle.onExit((code, signal) => this.onWorkerExit(plugin, slot, handle, generation, `后台程序意外退出（${signal ?? `退出码 ${code}`}）`));
      if (slot.handle !== handle) throw new PluginCallError("unavailable", slot.error ?? "插件后台程序已退出");
      this.scheduleIdleCheck(plugin, slot);
      this.changed();
      return handle;
    }, async (error: unknown) => {
      if (slot.kv) await slot.kv.settled();
      slot.kv = undefined;
      if (slot.generation === generation && !this.stopped) {
        if (this.supervisor.getState(key) === "inactive") this.supervisor.markRunning(key, { resetRestarts: true });
        this.crashed(plugin, slot, `后台程序启动失败：${error instanceof Error ? error.message : String(error)}`);
      }
      throw new PluginCallError("unavailable", error instanceof Error ? error.message : String(error));
    }).finally(() => { slot.starting = undefined; });
    slot.starting = opening;
    this.changed();
    return opening;
  }

  private onWorkerExit(plugin: LoadedPlugin, slot: WorkerSlot, handle: PluginWorkerHandle, generation: number, reason: string): void {
    if (slot.handle !== handle) return;
    slot.handle = undefined;
    this.cancelIdleCheck(slot);
    // The callback itself is delivered by the child exit event.
    this.trackExit(slot, Promise.resolve());
    if (slot.generation !== generation || this.stopped) return;
    // A worker that ran well for a while earns a fresh restart budget.
    if (slot.readyAt !== undefined && this.now() - slot.readyAt >= (this.options.stableAfterMs ?? 5 * 60_000)) this.supervisor.markRunning(plugin.key, { resetRestarts: true });
    this.crashed(plugin, slot, reason);
  }

  private crashed(plugin: LoadedPlugin, slot: WorkerSlot, reason: string): void {
    const key = plugin.key;
    slot.error = reason;
    this.log(key, "error", reason);
    const decision = this.supervisor.markExited(key, { crashed: true });
    if (decision.restart) {
      const autoRestart = pluginRestartsOnCrash(plugin.manifest);
      slot.state = autoRestart ? "restarting" : "stopped";
      slot.restartTimer = setTimeout(() => {
        slot.restartTimer = undefined;
        if (autoRestart) void this.ensureWorker(key).catch(() => undefined);
      }, decision.delayMs);
      slot.restartTimer.unref?.();
    } else {
      slot.state = decision.state === "errored" ? "errored" : "stopped";
    }
    this.changed();
  }

  private stopWorker(key: string, intent: PluginWorkerStopIntent): Promise<void> {
    const slot = this.slot(key);
    slot.generation += 1;
    if (slot.restartTimer) { clearTimeout(slot.restartTimer); slot.restartTimer = undefined; }
    this.cancelIdleCheck(slot);
    slot.exitIntent = intent;
    if (intent !== "idle") {
      const calls = slot.calls;
      slot.calls = new AbortController();
      calls.abort(new PluginCallError("unavailable", workerStopReason(intent)));
      slot.lastPanelCall = undefined;
    }
    slot.closing ??= slot.handle;
    slot.handle = undefined;
    slot.state = intent === "idle" ? "draining" : "stopped";
    const dispose = slot.closing?.dispose(intent);
    const exiting = slot.exiting ?? this.trackExit(slot, dispose ?? slot.starting?.then(() => undefined, () => undefined) ?? Promise.resolve());
    this.changed();
    return exiting;
  }

  private trackExit(slot: WorkerSlot, terminated: Promise<void>): Promise<void> {
    const exiting = terminated.then(async () => {
      if (slot.kv) await slot.kv.settled();
      const wentIdle = slot.exitIntent === "idle";
      // The store writes through to disk. Release its decoded values with this worker.
      slot.kv = undefined;
      slot.exiting = undefined;
      slot.closing = undefined;
      slot.exitIntent = undefined;
      if (wentIdle) {
        slot.state = "idle";
        this.changed();
      }
    });
    slot.exiting = exiting;
    return exiting;
  }

  private cancelIdleCheck(slot: WorkerSlot): void {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = undefined;
  }

  private scheduleIdleCheck(plugin: LoadedPlugin, slot: WorkerSlot, delay = plugin.manifest.idleShutdownMs): void {
    const idleMs = plugin.manifest.idleShutdownMs;
    const worker = slot.handle;
    if (idleMs === undefined || delay === undefined || !worker || slot.inFlightCalls > 0) return;
    this.cancelIdleCheck(slot);
    const panelRemaining = slot.lastPanelCall === undefined ? 0 : idleMs - (this.now() - slot.lastPanelCall);
    const timer = setTimeout(() => {
      void (async () => {
        const stillIdle = () => slot.idleTimer === timer && slot.handle === worker && slot.inFlightCalls === 0;
        if (!stillIdle()) return;
        const response = await worker.request(WORKER_METHODS.canIdleExit, {}, 5_000, "idle check").catch(() => undefined);
        if (!stillIdle()) return;
        const result = pluginWorkerIdleExitSchema.safeParse(response);
        if (result.success && result.data.ok) {
          this.supervisor.markExited(plugin.key, { crashed: false });
          await this.stopWorker(plugin.key, "idle");
        } else {
          this.scheduleIdleCheck(plugin, slot, result.success && !result.data.ok ? result.data.retryAfterMs : idleMs);
        }
      })();
    }, Math.max(delay, panelRemaining));
    slot.idleTimer = timer;
    timer.unref?.();
  }

  // ---- Helpers ----

  private loaded(): LoadedPlugin[] {
    return this.plugins.filter((plugin): plugin is LoadedPlugin => !!plugin.manifest && !!plugin.entryPath && !plugin.error);
  }

  private require(key: string): LoadedPlugin {
    const plugin = this.loaded().find((candidate) => candidate.key === key);
    if (!plugin) throw new PluginCallError("unavailable", "没有这个插件，或者它无法运行");
    return plugin;
  }

  /** Plugins are on unless the user turned them off. */
  private enabled(key: string): boolean {
    return this.state.read().enabled[key] !== false;
  }

  private granted(plugin: LoadedPlugin): PluginCapabilityKind[] {
    const declared = plugin.manifest.capabilities.map(({ kind }) => kind);
    const consent = plugin.thirdParty;
    return consent ? declared.filter((kind) => consent.approvedCapabilities.includes(kind)) : declared;
  }

  private settings(plugin: LoadedPlugin): Record<string, unknown> {
    return resolvePluginSettings(plugin.manifest.contributes.settings, this.state.read().settings[plugin.key] ?? {});
  }

  private dataDirectory(plugin: LoadedPlugin): string {
    if (plugin.thirdParty) return join(this.options.stateDirectory, "third-party-data", plugin.key);
    return this.options.dataDirectory(plugin.manifest);
  }

  private store(key: string): PluginKvStore {
    return this.slot(key).kv ??= new PluginKvStore(join(this.options.stateDirectory, key));
  }

  private slot(key: string): WorkerSlot {
    let slot = this.slots.get(key);
    if (!slot) {
      slot = { state: "stopped", generation: 0, calls: new AbortController(), inFlightCalls: 0, inFlightBytes: 0 };
      this.slots.set(key, slot);
    }
    return slot;
  }

  private closePanels(key: string): void {
    for (const [token, panel] of this.panelSessions) if (panel.pluginKey === key) this.panelSessions.delete(token);
    this.options.onPanelsClosed?.(key);
  }

  private scheduleTargets(): PluginScheduleTarget[] {
    return this.loaded().filter((plugin) => this.enabled(plugin.key))
      .flatMap((plugin) => plugin.manifest.contributes.schedules.map((schedule) => ({ pluginKey: plugin.key, schedule })));
  }

  private summary(plugin: DiscoveredPlugin): PluginSummary {
    const manifest = plugin.manifest;
    const slot = this.slots.get(plugin.key);
    const runnable = !!manifest && !!plugin.entryPath && !plugin.error;
    return {
      key: plugin.key,
      id: manifest?.id ?? plugin.key,
      name: manifest?.name ?? plugin.key,
      ...(manifest?.nameEn ? { nameEn: manifest.nameEn } : {}),
      ...(manifest?.descriptionEn ? { descriptionEn: manifest.descriptionEn } : {}),
      ...(manifest?.version ? { version: manifest.version } : {}),
      ...(manifest?.description ? { description: manifest.description } : {}),
      enabled: this.enabled(plugin.key),
      ...(plugin.error ? { error: plugin.error } : {}),
      workerState: slot?.state ?? "stopped",
      ...(slot?.error ? { workerError: slot.error } : {}),
      badge: runnable && this.enabled(plugin.key) ? this.badges.get(plugin.key) ?? 0 : 0,
      panels: runnable ? manifest!.contributes.panels.map((panel) => ({ id: panel.id, title: panel.title, ...(panel.titleEn ? { titleEn: panel.titleEn } : {}), ...(panel.icon ? { icon: panel.icon } : {}) })) : [],
      commands: manifest?.contributes.commands.map((command) => ({ id: command.id, title: command.title, ...(command.titleEn ? { titleEn: command.titleEn } : {}) })) ?? [],
      settings: manifest?.contributes.settings ?? [],
      settingValues: runnable ? this.settings(plugin as LoadedPlugin) : {},
      capabilities: manifest?.capabilities.map((capability) => capability.kind) ?? [],
      remotePaths: manifest?.capabilities.flatMap((capability) => capability.kind === "remote:read" ? capability.paths : []) ?? [],
      schedules: manifest?.contributes.schedules.map((schedule) => {
        const state = this.scheduler.state(plugin.key, schedule.id);
        const last = state?.runs.at(-1);
        return {
          id: schedule.id, title: schedule.title, ...(schedule.titleEn ? { titleEn: schedule.titleEn } : {}),
          ...(state?.lastRunAt ? { lastRunAt: state.lastRunAt } : {}),
          ...(state?.nextRunAt ? { nextRunAt: state.nextRunAt } : {}),
          ...(state?.lastError ? { lastError: state.lastError } : {}),
          ...(last ? { lastState: last.state } : {}),
        };
      }) ?? [],
      mcpTools: manifest?.contributes.mcpTools.map((tool) => ({ name: tool.name, readOnly: tool.readOnly })) ?? [],
    };
  }

  private changed(): void {
    this.options.onChange?.(this.list());
  }

  private log(key: string, level: "info" | "warn" | "error", message: string): void {
    this.options.log?.(key, level, redactSecrets(message));
  }
}
