import {
  CORE_ROUTING_DOMAINS,
  type CoreRoutingDomainId,
  type IpcMainLike,
} from "./core-bridge";
import { CoreRpcError } from "./core-launcher";
import { IPC_DOMAIN_ROUTES, type IpcDomainRoute } from "./ipc-routing-table";

export const DUAL_TRACK_IPC_STATS_CHANNEL = "elo-core:routing-stats";

export interface DomainRoutingStatsEntry {
  rustCalls: number;
  legacyCalls: number;
  fallbacks: number;
  errors: number;
}

export type DualTrackRoutingStats = Record<CoreRoutingDomainId, DomainRoutingStatsEntry>;

export interface DualTrackIpcLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface CoreBridgeRoutingLike {
  isDomainRust(domain: CoreRoutingDomainId | string): boolean;
  callCore<T = unknown>(
    method: string,
    params?: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal; retryOnRetire?: boolean },
  ): Promise<T>;
}

export interface InstallDualTrackIpcRouterOptions {
  /**
   * Sender trust predicate guarding Rust-routed IPC invocations and `elo-core:routing-stats`.
   * Untrusted senders are rejected with `CoreRpcError("UNAUTHORIZED", ...)` before reaching `elo-core`.
   */
  isTrustedSender?: (event: unknown) => boolean;
  /** Optional override routing table (defaults to `IPC_DOMAIN_ROUTES`). */
  routes?: readonly IpcDomainRoute[];
  /** Optional structured logger for `UNAVAILABLE` fallbacks (defaults to `console`). */
  logger?: DualTrackIpcLogger;
  measure?: (channel: string, run: () => unknown) => unknown;
}

export interface DualTrackIpcRouterHandle {
  /** Restores the original `ipcMain.handle` method and removes `elo-core:routing-stats`. */
  dispose(): void;
  /** Returns a deep snapshot of live per-domain `{ rustCalls, legacyCalls, fallbacks, errors }` counts. */
  getStats(): DualTrackRoutingStats;
  /** Total number of routes active in this dual-track IPC router. */
  readonly routesCount: number;
}

function createEmptyRoutingStats(): DualTrackRoutingStats {
  const entries = CORE_ROUTING_DOMAINS.map((domain) => [
    domain,
    { rustCalls: 0, legacyCalls: 0, fallbacks: 0, errors: 0 },
  ]);
  return Object.fromEntries(entries) as DualTrackRoutingStats;
}

function cloneRoutingStats(stats: DualTrackRoutingStats): DualTrackRoutingStats {
  const entries = CORE_ROUTING_DOMAINS.map((domain) => [domain, { ...stats[domain] }]);
  return Object.fromEntries(entries) as DualTrackRoutingStats;
}

function isUnavailableCoreError(error: unknown): boolean {
  if (error instanceof CoreRpcError) {
    return error.code === "UNAVAILABLE";
  }
  if (error && typeof error === "object" && "code" in error) {
    return (error as { code?: unknown }).code === "UNAVAILABLE";
  }
  return false;
}

/**
 * Installs a dual-track IPC router around `ipcMain.handle` so that live `window.moshi`
 * Electron IPC calls dynamically route to Rust `elo-core` when a domain switch is enabled
 * in `Settings -> Engine Rollout`, and seamlessly execute on Legacy Node when disabled.
 */
export function installDualTrackIpcRouter(
  ipcMain: IpcMainLike,
  coreBridge: CoreBridgeRoutingLike,
  options: InstallDualTrackIpcRouterOptions = {},
): DualTrackIpcRouterHandle {
  const routes = options.routes ?? IPC_DOMAIN_ROUTES;
  const routesByChannel = new Map<string, IpcDomainRoute[]>();
  for (const route of routes) {
    const existing = routesByChannel.get(route.channel);
    if (existing) {
      existing.push(route);
    } else {
      routesByChannel.set(route.channel, [route]);
    }
  }

  const stats = createEmptyRoutingStats();
  const isTrustedSender = options.isTrustedSender;
  const logger: DualTrackIpcLogger = options.logger ?? {
    warn: (message, meta) => console.warn(message, meta),
  };

  const hasOwnHandle = Object.prototype.hasOwnProperty.call(ipcMain, "handle");
  const rawOriginalHandle = ipcMain.handle;
  const invokeOriginalHandle: IpcMainLike["handle"] = (channel, listener) => {
    const { measure } = options;
    rawOriginalHandle.call(ipcMain, channel, measure
      ? (event, ...args) => measure(channel, () => listener(event, ...args))
      : listener);
  };

  // Register live routing telemetry channel directly on the original handle.
  ipcMain.removeHandler?.(DUAL_TRACK_IPC_STATS_CHANNEL);
  invokeOriginalHandle(DUAL_TRACK_IPC_STATS_CHANNEL, (event: unknown) => {
    if (isTrustedSender && !isTrustedSender(event)) {
      throw new CoreRpcError("UNAUTHORIZED", "Untrusted IPC sender");
    }
    return cloneRoutingStats(stats);
  });

  const wrappedHandle: IpcMainLike["handle"] = (channel, legacyHandler) => {
    const channelRoutes = routesByChannel.get(channel);
    if (!channelRoutes || channelRoutes.length === 0) {
      invokeOriginalHandle(channel, legacyHandler);
      return;
    }

    invokeOriginalHandle(channel, async (event: unknown, ...args: unknown[]) => {
      const route = channelRoutes.find((candidate) =>
        candidate.matchArgs ? candidate.matchArgs(args) : true,
      );
      if (!route) {
        return await legacyHandler(event, ...args);
      }

      const domainStats = stats[route.domain];
      const useRust = !route.legacyOnly && coreBridge.isDomainRust(route.domain);

      // Enforce Electron's sender trust boundary before shared validation or forwarding to elo-core.
      if ((useRust || route.validateArgs) && isTrustedSender && !isTrustedSender(event)) {
        domainStats.errors += 1;
        throw new CoreRpcError("UNAUTHORIZED", "Untrusted IPC sender");
      }

      route.validateArgs?.(args);
      if (!useRust) {
        domainStats.legacyCalls += 1;
        return await legacyHandler(event, ...args);
      }

      const params = route.buildParams ? route.buildParams(args) : (args[0] ?? {});
      try {
        const result = await coreBridge.callCore(route.method, params);
        domainStats.rustCalls += 1;
        return route.adaptResult ? route.adaptResult(result, args) : result;
      } catch (error) {
        if (isUnavailableCoreError(error) && route.fallbackOnUnavailable !== false) {
          domainStats.fallbacks += 1;
          logger.warn("Dual-track IPC falling back to legacy Node handler after elo-core UNAVAILABLE", {
            channel,
            domain: route.domain,
            method: route.method,
            error: error instanceof Error ? error.message : String(error),
          });
          return await legacyHandler(event, ...args);
        }
        domainStats.errors += 1;
        throw error;
      }
    });
  };

  ipcMain.handle = wrappedHandle;

  let disposed = false;
  return {
    routesCount: routes.length,

    getStats(): DualTrackRoutingStats {
      return cloneRoutingStats(stats);
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (ipcMain.handle === wrappedHandle) {
        if (hasOwnHandle) {
          ipcMain.handle = rawOriginalHandle;
        } else {
          delete (ipcMain as Partial<IpcMainLike>).handle;
        }
      }
      ipcMain.removeHandler?.(DUAL_TRACK_IPC_STATS_CHANNEL);
    },
  };
}
