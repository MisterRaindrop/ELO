import type { TerminalAgentId } from "../../shared/agent-catalog";
import type {
  ProviderQuotaSnapshot,
  RateLimitsRefreshInput,
  RateLimitsSnapshot,
} from "../../shared/rate-limits";
import { createAntigravityRateLimitProvider } from "./antigravity-provider";
import { createClaudeRateLimitProvider } from "./claude-provider";
import { createCodexRateLimitProvider } from "./codex-provider";
import { createCursorRateLimitProvider } from "./cursor-provider";
import { createOpenCodeRateLimitProvider } from "./opencode-provider";
import type { RateLimitFetchOptions, RateLimitProvider } from "./types";

export const CACHE_TTL_MS = 5 * 60_000;

interface DefaultProviderOptions {
  env?: (provider?: TerminalAgentId, accountId?: string) => Promise<NodeJS.ProcessEnv> | NodeJS.ProcessEnv;
  disableSystemKeychain?: boolean;
  disableCliProbes?: boolean;
  fetchFn?: typeof fetch;
}

interface FetchContext {
  env: NodeJS.ProcessEnv;
  /** Undefined for launch overrides that cannot be attributed to a managed or system account. */
  accountId?: string;
  /** The selected account can still be checked after an unattributed fetch. */
  activeAccountId?: string;
}

export interface RateLimitServiceOptions extends DefaultProviderOptions {
  providers?: readonly RateLimitProvider[];
  cacheTtlMs?: number;
  now?: () => number;
  /** Explicit account ids are used only for non-mutating failover probes. */
  resolveFetchContext?: (provider: TerminalAgentId, accountId?: string) => Promise<FetchContext>;
  /** Recheck the active account on completion. Also supplies the initial id without resolveFetchContext. */
  accountIdentity?: (provider: TerminalAgentId) => Promise<string | undefined>;
  isProviderEnabled?: (provider: TerminalAgentId) => boolean | Promise<boolean>;
  /** Return false to skip automatic refreshes while allowing manual quota checks. */
  isBackgroundPollingEnabled?: (provider: "cursor" | "opencode" | "antigravity") => boolean | Promise<boolean>;
}

interface CacheEntry {
  snapshot: ProviderQuotaSnapshot;
  fetchedAtMs: number;
  accountId?: string;
}

/** Creates the default ordered set of pluggable quota providers. */
export function createDefaultRateLimitProviders(
  options: DefaultProviderOptions & { now?: () => Date } = {},
): RateLimitProvider[] {
  const { now, disableSystemKeychain, disableCliProbes, fetchFn } = options;
  const http = fetchFn ? { fetchFn } : {};
  const keychain = disableSystemKeychain ? { disableKeychain: true } : {};
  // Bind each resolved environment to its own request. A failover probe can run
  // concurrently with the active account's refresh for the same provider.
  const scoped = (create: (env: DefaultProviderOptions["env"]) => RateLimitProvider): RateLimitProvider => {
    const provider = create(options.env);
    return {
      id: provider.id,
      fetch({ env, ...input }: RateLimitFetchOptions & { env?: NodeJS.ProcessEnv } = {}) {
        return (env ? create(() => env) : provider).fetch(input);
      },
    };
  };
  return [
    scoped((env) => createClaudeRateLimitProvider({
      now, env: env && ((accountId) => env("claude", accountId)), ...keychain, ...http,
    })),
    scoped((env) => createCodexRateLimitProvider({
      now, env: env && ((accountId) => env("codex", accountId)), probeLocalCli: !disableCliProbes,
    })),
    scoped((env) => createAntigravityRateLimitProvider({
      now, env: env && (() => env("antigravity")),
      ...(disableCliProbes ? { resolveCommand: async () => undefined } : {}),
    })),
    scoped((env) => createCursorRateLimitProvider({ now, env: env && (() => env("cursor")), ...keychain, ...http })),
    scoped((env) => createOpenCodeRateLimitProvider({
      now, env: env && ((accountId) => env("opencode", accountId)), ...http,
    })),
  ];
}

function cloneProviderSnapshot(snapshot: ProviderQuotaSnapshot): ProviderQuotaSnapshot {
  return {
    ...snapshot,
    ...(snapshot.rateLimitResetCredits ? { rateLimitResetCredits: { ...snapshot.rateLimitResetCredits } } : {}),
    windows: snapshot.windows.map((window) => ({ ...window })),
  };
}

/**
 * Coordinates pluggable rate-limit providers with per-provider TTL caching,
 * in-flight request deduplication, error isolation, and reactive snapshot notifications.
 */
export class RateLimitService {
  private readonly providerList: RateLimitProvider[] = [];
  private readonly providerMap = new Map<TerminalAgentId, RateLimitProvider>();
  private readonly cache = new Map<TerminalAgentId, CacheEntry>();
  private readonly inFlight = new Map<TerminalAgentId, Promise<void>>();
  private readonly controllers = new Map<TerminalAgentId, AbortController>();
  private readonly listeners = new Set<(snapshot: RateLimitsSnapshot) => void>();
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly isProviderEnabled?: (provider: TerminalAgentId) => boolean | Promise<boolean>;

  constructor(private readonly options: RateLimitServiceOptions = {}) {
    this.cacheTtlMs = options.cacheTtlMs ?? CACHE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.isProviderEnabled = options.isProviderEnabled;

    const initialProviders = options.providers ?? createDefaultRateLimitProviders({
      env: options.env,
      disableSystemKeychain: options.disableSystemKeychain,
      disableCliProbes: options.disableCliProbes,
      fetchFn: options.fetchFn,
      now: () => new Date(this.now()),
    });
    for (const provider of initialProviders) {
      this.register(provider);
    }
  }

  /** Registered providers in display/registration order. */
  get providers(): readonly RateLimitProvider[] {
    return [...this.providerList];
  }

  /** Registers a new provider (or replaces an existing provider with the same id). */
  register(provider: RateLimitProvider): void {
    const existingIndex = this.providerList.findIndex((item) => item.id === provider.id);
    if (existingIndex >= 0) {
      this.providerList[existingIndex] = provider;
      this.cache.delete(provider.id);
      this.controllers.get(provider.id)?.abort();
      this.controllers.delete(provider.id);
      this.inFlight.delete(provider.id);
    } else {
      this.providerList.push(provider);
    }
    this.providerMap.set(provider.id, provider);
  }

  /** Returns the current cached snapshot without triggering network/disk fetches. */
  getSnapshot(): RateLimitsSnapshot {
    const providers: ProviderQuotaSnapshot[] = [];
    let latestMs = -Infinity;
    let lastUpdatedAt: string | undefined;

    for (const provider of this.providerList) {
      const entry = this.cache.get(provider.id);
      if (!entry) continue;
      const cloned = cloneProviderSnapshot(entry.snapshot);
      providers.push(cloned);
      const parsedMs = Date.parse(cloned.updatedAt);
      if (Number.isFinite(parsedMs) && parsedMs >= latestMs) {
        latestMs = parsedMs;
        lastUpdatedAt = cloned.updatedAt;
      }
    }

    return {
      providers,
      refreshing: this.inFlight.size > 0,
      ...(lastUpdatedAt ? { lastUpdatedAt } : {}),
    };
  }

  /** The account provenance of this cache entry, kept out of the desktop DTO. */
  getAccountScopedSnapshot(provider: TerminalAgentId, accountId: string): ProviderQuotaSnapshot | undefined {
    const entry = this.cache.get(provider);
    return entry?.accountId === accountId ? cloneProviderSnapshot(entry.snapshot) : undefined;
  }

  /**
   * Non-mutating quota probe for a specific provider account (used by cross-account auto-failover).
   * Never reads or writes the service's active-account cache, in-flight map, or subscribers.
   */
  async probeAccount(
    provider: TerminalAgentId,
    accountId: string,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<ProviderQuotaSnapshot | undefined> {
    const target = this.providerMap.get(provider);
    if (!target) return undefined;
    const timeoutMs = options.timeoutMs ?? 8_000;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => controller.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) controller.abort(options.signal.reason);
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => controller.abort(new Error("Account quota probe timed out")), timeoutMs);
      timer.unref?.();
    }
    try {
      if (this.isProviderEnabled && !(await this.isProviderEnabled(provider))) return undefined;
      const context = await this.options.resolveFetchContext?.(provider, accountId);
      if (controller.signal.aborted || (context && context.accountId !== accountId)) return undefined;
      const input = { signal: controller.signal, accountId, ...(context && { env: context.env }) };
      const fetched = await target.fetch(input);
      return cloneProviderSnapshot({
        ...fetched,
        provider,
        windows: Array.isArray(fetched.windows) ? fetched.windows.map((window) => ({ ...window })) : [],
        updatedAt: fetched.updatedAt || new Date(this.now()).toISOString(),
      });
    } catch {
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  /** Subscribes to snapshot changes (including refreshing state transitions). */
  subscribe(listener: (snapshot: RateLimitsSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Honors the TTL unless forced. Manual refreshes bypass background opt-outs. */
  async refresh(input: RateLimitsRefreshInput = {}, source: "background" | "manual" = "background"): Promise<RateLimitsSnapshot> {
    const targets: RateLimitProvider[] = input.provider
      ? (() => {
          const found = this.providerMap.get(input.provider);
          return found ? [found] : [];
        })()
      : [...this.providerList];

    if (targets.length === 0) {
      return this.getSnapshot();
    }

    const force = input.force === true;
    const tasks: Promise<void>[] = [];
    let startedAny = false;
    let changed = false;

    for (const provider of targets) {
      if (source === "background" && (provider.id === "cursor" || provider.id === "opencode" || provider.id === "antigravity")) {
        try {
          if (await this.options.isBackgroundPollingEnabled?.(provider.id) === false) continue;
        } catch {
          continue;
        }
      }
      if (this.isProviderEnabled) {
        let enabled: boolean;
        try {
          const result = this.isProviderEnabled(provider.id);
          enabled = (typeof result === "boolean" ? result : await result) === true;
        } catch {
          enabled = false;
        }
        if (!enabled) {
          const hadCache = this.cache.delete(provider.id);
          const hadInFlight = this.inFlight.delete(provider.id);
          const controller = this.controllers.get(provider.id);
          if (controller) {
            this.controllers.delete(provider.id);
            controller.abort();
          }
          if (hadCache || hadInFlight || controller) {
            changed = true;
          }
          continue;
        }
      }
      if (!force && this.isCacheFresh(provider.id)) {
        continue;
      }
      const existing = this.inFlight.get(provider.id);
      if (existing) {
        tasks.push(existing);
        continue;
      }
      startedAny = true;
      tasks.push(this.startProviderFetch(provider));
    }

    if (startedAny || changed) {
      this.emit();
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
      if (startedAny) {
        this.emit();
      }
    }

    return this.getSnapshot();
  }

  /** Clears cached quota and aborts in-flight fetches for one provider (or all), emitting if anything changed. */
  invalidate(provider?: TerminalAgentId): void {
    let changed = false;
    const ids = provider
      ? [provider]
      : [...new Set([...this.cache.keys(), ...this.inFlight.keys(), ...this.controllers.keys()])];
    for (const id of ids) {
      const hadCache = this.cache.delete(id);
      const hadInFlight = this.inFlight.delete(id);
      const controller = this.controllers.get(id);
      if (controller) {
        this.controllers.delete(id);
        controller.abort();
      }
      if (hadCache || hadInFlight || controller) {
        changed = true;
      }
    }
    if (changed) {
      this.emit();
    }
  }

  /** Aborts in-flight fetches and clears listeners. */
  dispose(): void {
    for (const controller of this.controllers.values()) {
      controller.abort();
    }
    this.controllers.clear();
    this.inFlight.clear();
    this.listeners.clear();
  }

  private isCacheFresh(id: TerminalAgentId): boolean {
    const entry = this.cache.get(id);
    if (!entry) return false;
    // Allow transient errors to be retried on the next refresh instead of pinning them for the full TTL.
    if (entry.snapshot.status === "error") return false;
    return this.now() - entry.fetchedAtMs < this.cacheTtlMs;
  }

  private startProviderFetch(provider: RateLimitProvider): Promise<void> {
    const { id } = provider;
    const controller = new AbortController();
    this.controllers.set(id, controller);
    const isCurrent = (): boolean =>
      this.providerMap.get(id) === provider && this.controllers.get(id) === controller;
    const failure = (): ProviderQuotaSnapshot => ({
      provider: id, status: "error", windows: [], updatedAt: new Date(this.now()).toISOString(), error: "查询额度失败",
    });

    const run = async (): Promise<void> => {
      const { resolveFetchContext, accountIdentity } = this.options;
      const context = resolveFetchContext ? await resolveFetchContext(id) : undefined;
      // An explicit lack of attribution must never fall back to the selected account.
      const accountId = context ? context.accountId : accountIdentity ? await accountIdentity(id) : undefined;
      if (!isCurrent()) return;
      const input = {
        signal: controller.signal,
        ...(accountId !== undefined && { accountId }),
        ...(context && { env: context.env }),
      };
      let fetched: ProviderQuotaSnapshot;
      try {
        fetched = await provider.fetch(input);
      } catch {
        fetched = failure();
      }
      if (!isCurrent()) return;
      if (accountIdentity && (context?.activeAccountId ?? accountId) !== await accountIdentity(id)) {
        if (isCurrent()) this.cache.delete(id);
        return;
      }
      if (!isCurrent()) return;
      const entry = this.cache.get(id);
      // Two unattributed launch overrides may refer to different accounts.
      const unattributed = context?.activeAccountId !== undefined && accountId === undefined;
      const previous = !unattributed && entry?.accountId === accountId ? entry?.snapshot : undefined;
      this.cache.set(id, {
        snapshot: this.mergeWithPreviousOnError(id, fetched, previous),
        fetchedAtMs: this.now(),
        accountId,
      });
    };

    const task = run().catch(() => {
      // Context resolution or verification failed. Do not reuse any account's windows.
      if (isCurrent()) this.cache.set(id, { snapshot: failure(), fetchedAtMs: this.now() });
    }).finally(() => {
      if (this.controllers.get(id) === controller) {
        this.controllers.delete(id);
        this.inFlight.delete(id);
      }
    });
    this.inFlight.set(id, task);
    return task;
  }

  private mergeWithPreviousOnError(
    providerId: TerminalAgentId,
    next: ProviderQuotaSnapshot,
    previous: ProviderQuotaSnapshot | undefined,
  ): ProviderQuotaSnapshot {
    const safeNext: ProviderQuotaSnapshot = {
      ...next,
      provider: providerId,
      windows: Array.isArray(next.windows) ? next.windows.map((w) => ({ ...w })) : [],
      updatedAt: next.updatedAt || new Date(this.now()).toISOString(),
    };

    if (
      safeNext.status === "error" &&
      safeNext.windows.length === 0 &&
      previous &&
      previous.windows.length > 0
    ) {
      return {
        ...safeNext,
        ...(!safeNext.plan && previous.plan ? { plan: previous.plan } : {}),
        windows: previous.windows.map((w) => ({ ...w })),
      };
    }

    return safeNext;
  }

  private emit(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber exceptions so one failing listener never breaks others.
      }
    }
  }
}
