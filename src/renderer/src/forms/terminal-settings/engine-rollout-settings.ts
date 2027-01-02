import type { TerminalDaemonDiagnostic } from "../../../../shared/settings/terminal-channels";

/** Mirrors `elo_protocol::domain::DomainId` (kebab-case wire identifiers). */
export const ENGINE_ROLLOUT_DOMAINS = [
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

export type EngineRolloutDomainId = (typeof ENGINE_ROLLOUT_DOMAINS)[number];

/** Mirrors `elo_protocol::domain::EngineTarget` ("rust" | "legacy-node"). */
export type EngineTarget = "rust" | "legacy-node";

export interface DomainRoutingConfig {
  domains: Partial<Record<EngineRolloutDomainId, EngineTarget>>;
}

export interface EngineRolloutSettings extends DomainRoutingConfig {
  defaultEngine: EngineTarget;
}

export const ENGINE_ROLLOUT_STORAGE_KEY = "moshi-hub.engine-rollout";

export const engineRoutingChannels = {
  get: "engine-routing:get",
  set: "engine-routing:set",
} as const;

export type EngineRolloutStorage = Pick<Storage, "getItem" | "setItem">;

const VALID_DOMAINS = new Set<string>(ENGINE_ROLLOUT_DOMAINS);

function browserStorage(): EngineRolloutStorage | undefined {
  try {
    const candidate = globalThis.window?.localStorage;
    if (candidate && typeof candidate.getItem === "function" && typeof candidate.setItem === "function") {
      return candidate;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function isEngineTarget(value: unknown): value is EngineTarget {
  return value === "rust" || value === "legacy-node";
}

/** The Knowledge Base runs on Rust unless the user chose Node for it. */
export function defaultEngineRolloutSettings(): EngineRolloutSettings {
  return {
    defaultEngine: "legacy-node",
    domains: { knowledge: "rust" },
  };
}

export function normalizeEngineRolloutSettings(input: unknown): EngineRolloutSettings {
  const base = defaultEngineRolloutSettings();
  if (!input || typeof input !== "object") return base;
  const candidate = input as {
    defaultEngine?: unknown;
    domains?: unknown;
  };
  const defaultEngine: EngineTarget = isEngineTarget(candidate.defaultEngine)
    ? candidate.defaultEngine
    : "legacy-node";
  const domains = base.domains;
  if (candidate.domains && typeof candidate.domains === "object" && !Array.isArray(candidate.domains)) {
    for (const [key, value] of Object.entries(candidate.domains as Record<string, unknown>)) {
      if (VALID_DOMAINS.has(key) && isEngineTarget(value)) {
        domains[key as EngineRolloutDomainId] = value;
      }
    }
  }
  return { defaultEngine, domains };
}

export function loadEngineRolloutSettings(
  storage: EngineRolloutStorage | undefined = browserStorage(),
): EngineRolloutSettings {
  if (!storage) return defaultEngineRolloutSettings();
  try {
    const raw = storage.getItem(ENGINE_ROLLOUT_STORAGE_KEY);
    if (!raw) return defaultEngineRolloutSettings();
    return normalizeEngineRolloutSettings(JSON.parse(raw));
  } catch {
    return defaultEngineRolloutSettings();
  }
}

export function saveEngineRolloutSettings(
  settings: EngineRolloutSettings,
  storage: EngineRolloutStorage | undefined = browserStorage(),
): EngineRolloutSettings {
  const normalized = normalizeEngineRolloutSettings(settings);
  if (!storage) return normalized;
  try {
    storage.setItem(ENGINE_ROLLOUT_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Settings remain usable in memory when browser storage is unavailable.
  }
  return normalized;
}

export function resolveDomainTarget(
  settings: EngineRolloutSettings,
  domain: EngineRolloutDomainId,
): EngineTarget {
  return settings.domains[domain] ?? "legacy-node";
}

export function countRustDomains(settings: EngineRolloutSettings): number {
  let count = 0;
  for (const domain of ENGINE_ROLLOUT_DOMAINS) {
    if (resolveDomainTarget(settings, domain) === "rust") count += 1;
  }
  return count;
}

export function hasAnyRustEnabled(settings: EngineRolloutSettings): boolean {
  return settings.defaultEngine === "rust" || countRustDomains(settings) > 0;
}

export function rollbackAllToLegacyNode(): EngineRolloutSettings {
  return { defaultEngine: "legacy-node", domains: { knowledge: "legacy-node" } };
}

export type DaemonFallbackStatus =
  | { kind: "idle" }
  | { kind: "unavailable" }
  | {
      kind: "routing-blocked";
      reason: NonNullable<TerminalDaemonDiagnostic["routingBlock"]>;
      activeEngine: "rust" | "node";
      daemonVersion: string;
    }
  | {
      kind: "fallback-to-node";
      daemonVersion: string;
      terminals: number;
    }
  | {
      kind: "coexistence";
      activeEngine: "rust" | "node";
      daemonCount: number;
      rustTerminals: number;
      nodeTerminals: number;
    }
  | {
      kind: "rust-active";
      daemonVersion: string;
      terminals: number;
    }
  | {
      kind: "node-active";
      daemonVersion: string;
      terminals: number;
    };

export function analyzeDaemonFallback(
  settings: EngineRolloutSettings,
  diagnostics: readonly TerminalDaemonDiagnostic[] | null | undefined,
): DaemonFallbackStatus {
  if (diagnostics === null) return { kind: "unavailable" };
  if (!diagnostics || diagnostics.length === 0) return { kind: "idle" };

  const current = diagnostics.find((item) => item.isCurrentOwn) ?? diagnostics[0]!;
  const blocked = diagnostics.find((item) => item.routingBlock !== undefined);
  if (blocked?.routingBlock) {
    return {
      kind: "routing-blocked",
      reason: blocked.routingBlock,
      activeEngine: current.engine,
      daemonVersion: current.daemonVersion,
    };
  }

  if (settings.defaultEngine === "rust" && current.engine === "node") {
    return {
      kind: "fallback-to-node",
      daemonVersion: current.daemonVersion,
      terminals: current.terminals,
    };
  }

  if (diagnostics.length > 1) {
    let rustTerminals = 0;
    let nodeTerminals = 0;
    for (const item of diagnostics) {
      if (item.engine === "rust") rustTerminals += item.terminals;
      else nodeTerminals += item.terminals;
    }
    return {
      kind: "coexistence",
      activeEngine: current.engine,
      daemonCount: diagnostics.length,
      rustTerminals,
      nodeTerminals,
    };
  }

  if (current.engine === "rust") {
    return {
      kind: "rust-active",
      daemonVersion: current.daemonVersion,
      terminals: current.terminals,
    };
  }

  return {
    kind: "node-active",
    daemonVersion: current.daemonVersion,
    terminals: current.terminals,
  };
}
