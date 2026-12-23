import { constants } from "node:os";
import { z } from "zod";
import { ACTIVITY_REDACTED } from "../../shared/activity";
import type { PluginSummary, PluginWorkerState } from "../../shared/plugins/plugin-ipc";
import { createMobileTextRedactor } from "./mobile-credential-text";

export interface MobilePluginStatus {
  id: string;
  name: string;
  version: string | null;
  enabled: boolean;
  hasWorker: boolean;
  workerState: "running" | "stopped" | "starting" | "error" | "none";
  workerError: string | null;
  lastRestartAt: string | null;
}

export interface MobilePluginsSnapshot {
  plugins: MobilePluginStatus[];
}

export interface MobilePluginCatalogEntry extends Pick<PluginSummary, "key" | "name" | "version" | "enabled" | "workerState" | "workerError"> {
  /** Whether the plugin has a usable worker entry point. */
  hasWorker: boolean;
}

export interface MobilePluginsDependencies {
  /** The live bundled catalog. Each key is the one used by the plugin service. */
  listBundledPlugins(): readonly MobilePluginCatalogEntry[];
  restartWorker(pluginId: string): unknown;
  setEnabled(pluginId: string, enabled: boolean): unknown;
}

type MobilePluginActionResult = { ok: boolean; plugin: MobilePluginStatus };

const pluginId = z.string().max(129).regex(/^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)*$/u);
const restartRequest = z.strictObject({ pluginId });
const toggleRequest = z.strictObject({ pluginId, enabled: z.boolean() });

const mobileWorkerStates: Record<PluginWorkerState, MobilePluginStatus["workerState"]> = {
  running: "running",
  stopped: "stopped",
  starting: "starting",
  restarting: "starting",
  errored: "error",
  draining: "stopped",
  idle: "stopped",
};

const maxWorkerErrorLength = 240;
const redactWorkerText = createMobileTextRedactor();
const workerErrorFallback = "Worker failed. See plugin logs on the Mac.";

function publicWorkerError(error: string | undefined, key: string): string | null {
  if (!error) return null;
  if (error.length > maxWorkerErrorLength) return workerErrorFallback;
  const redacted = redactWorkerText(error);
  if (redacted !== error) return ACTIVITY_REDACTED;

  // Only forward known runtime diagnostics with bounded numeric fields or an OS signal.
  // Startup failures can include arbitrary worker output, including credentials with no known shape.
  const exit = /^后台程序意外退出（(?:退出码 (-?\d{1,10}|null)|(SIG[A-Z0-9]+))）$/u.exec(redacted);
  const signal = exit?.[2];
  if (exit?.[1] || (signal && Object.hasOwn(constants.signals, signal))) return redacted;

  const startupPrefix = "后台程序启动失败：";
  if (!redacted.startsWith(startupPrefix)) return workerErrorFallback;
  const timeoutPrefix = `${startupPrefix}[plugin:${key}] worker did not become ready within `;
  if (redacted.startsWith(timeoutPrefix) && /^\d{1,10}ms$/u.test(redacted.slice(timeoutPrefix.length))) return redacted;
  return "Worker failed to start. See plugin logs on the Mac.";
}

function publicError(message: string): Error {
  const error = new Error(message);
  delete error.stack;
  return error;
}

function readRequest<T>(schema: z.ZodType<T>, input: unknown): T {
  try {
    if (input && typeof input === "object") {
      const prototype = Object.getPrototypeOf(input);
      if (prototype === Object.prototype || prototype === null) return schema.parse(input);
    }
  } catch {
    // Schema diagnostics and property access errors can contain request data.
  }
  throw publicError("Invalid plugin request.");
}

export function createMobilePluginsHandlers(deps: MobilePluginsDependencies) {
  // PluginService does not expose restart timestamps. Track completed mobile reset requests here.
  const lastRestartAt = new Map<string, string>();
  const mutations = new Map<string, Promise<MobilePluginActionResult>>();

  function list(): MobilePluginsSnapshot {
    try {
      const plugins = deps.listBundledPlugins().filter((entry) => pluginId.safeParse(entry.key).success);
      return {
        plugins: plugins.map((entry) => ({
          id: entry.key,
          name: entry.name,
          version: entry.version ?? null,
          enabled: entry.enabled,
          hasWorker: entry.hasWorker,
          workerState: entry.hasWorker ? mobileWorkerStates[entry.workerState] : "none",
          workerError: entry.hasWorker ? publicWorkerError(entry.workerError, entry.key) : null,
          lastRestartAt: entry.hasWorker ? lastRestartAt.get(entry.key) ?? null : null,
        })),
      };
    } catch {
      throw publicError("Could not list bundled plugins on the Mac.");
    }
  }

  function requirePlugin(key: string): MobilePluginStatus {
    const plugin = list().plugins.find((entry) => entry.id === key);
    if (!plugin) throw publicError("Unknown bundled plugin.");
    return plugin;
  }

  function mutate(key: string, action: () => Promise<MobilePluginActionResult>): Promise<MobilePluginActionResult> {
    // Revalidate each queued action once earlier actions for the same plugin have finished.
    const previous = mutations.get(key);
    const next = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(action);
    mutations.set(key, next);
    return next.finally(() => {
      if (mutations.get(key) === next) mutations.delete(key);
    });
  }

  return {
    list,
    async restartWorker(input: unknown): Promise<MobilePluginActionResult> {
      const { pluginId: key } = readRequest(restartRequest, input);
      return mutate(key, async () => {
        const plugin = requirePlugin(key);
        if (!plugin.hasWorker) throw publicError("This plugin has no background worker.");
        if (!plugin.enabled) throw publicError("Enable the plugin before restarting its worker.");
        try {
          await deps.restartWorker(key);
        } catch {
          throw publicError("Could not restart the plugin worker on the Mac.");
        }
        const restarted = requirePlugin(key);
        if (restarted.workerState !== "running") return { ok: false, plugin: restarted };
        const at = new Date().toISOString();
        lastRestartAt.set(key, at);
        return { ok: true, plugin: { ...restarted, lastRestartAt: at } };
      });
    },
    async toggle(input: unknown): Promise<MobilePluginActionResult> {
      const { pluginId: key, enabled } = readRequest(toggleRequest, input);
      return mutate(key, async () => {
        requirePlugin(key);
        try {
          await deps.setEnabled(key, enabled);
        } catch {
          throw publicError("Could not change the plugin's enabled state on the Mac.");
        }
        const updated = requirePlugin(key);
        return { ok: updated.enabled === enabled, plugin: updated };
      });
    },
  };
}
