// Internal contracts shared between discovery/registry (probe, latest-release, registry)
// and execution/orchestration (gate, updater-runner, AgentCliUpdateService).

import type { HostRecord } from "../../shared/contracts";
import type {
  AgentCliInstallChannel,
  AgentCliUpdateAgent,
  AgentCliUpdateVerificationOutcome,
} from "../../shared/agent-cli-update";

export type AgentCliReleaseSource =
  | { kind: "claude" }
  | { kind: "npm"; package: string }
  | { kind: "github"; repo: string; tagPrefix: string }
  | { kind: "acp-registry"; id: string };

export type AgentCliUpdatePlan =
  | {
      runnable: true;
      args: readonly string[];
      channel: AgentCliInstallChannel;
      /** Command displayed in UI / failure diagnostics. */
      displayCommand: string;
      /** True when a successful update applies on next CLI start (e.g. Kimi native). */
      deferredRestart?: true;
    }
  | {
      runnable: false;
      channel: AgentCliInstallChannel;
      command: string;
    };

export interface DiscoveredAgentCli {
  agent: AgentCliUpdateAgent;
  command: string;
  programPath: string;
  /** Resolved real path; null when target cannot be reliably verified. */
  realPath: string | null;
  /** Canonical lock target shared across agents pointing at the same installation. */
  canonicalTarget: string;
  /** File identity fingerprint (e.g. mtime:size:ino) or null if stat unavailable. */
  stamp: string | null;
  /** Opaque identity hash combining programPath + realPath + canonicalTarget. */
  installId: string;
  installedVersion: string | null;
  /** True when --version timed out or returned non-zero. */
  versionReadFailed?: boolean;
}

export interface HostProbeResult {
  hostId: string;
  connectionKey: string;
  probedAt: string;
  discovered: DiscoveredAgentCli[];
  /** Verified login + installer PATH resolved during host discovery. */
  searchPath?: string;
  error?: string;
}

export interface LatestReleaseResult {
  version: string | null;
  stale: boolean;
}

export interface AgentCliUpdateRegistryEntry {
  agent: AgentCliUpdateAgent;
  command: string;
  /** Optional custom parser for --version stdout+stderr. */
  parseVersion?: (output: string) => string | null;
  /** Launcher invokes a newer copy outside its own binary path. */
  updatesOutsideLauncher?: true;
  /** Successful native update swaps on next CLI launch rather than immediately. */
  deferredRestart?: true;
  latestSource: (installedVersion: string) => AgentCliReleaseSource;
  planUpdate: (input: {
    installedVersion: string;
    programPath: string;
    realPath: string | null;
    platform: NodeJS.Platform | "linux";
  }) => AgentCliUpdatePlan;
  /** Detect whether stdout/stderr indicates a deferred-restart staged update (e.g. Kimi). */
  detectDeferredRestart?: (output: string) => boolean;
}

export interface AgentCliProbeProvider {
  probeHost(
    host: HostRecord,
    connectionKey: string,
    options?: {
      agents?: readonly AgentCliUpdateAgent[];
      skipAgents?: ReadonlySet<AgentCliUpdateAgent>;
      recheckVersions?: ReadonlySet<AgentCliUpdateAgent>;
      isLocal?: boolean;
    },
  ): Promise<HostProbeResult>;
  invalidateVersionCache(connectionKey: string, canonicalTarget?: string): void;
  forgetHost(connectionKey: string): void;
}

export interface LatestReleaseProvider {
  getLatest(
    source: AgentCliReleaseSource,
    options?: { bypassCooldown?: boolean },
  ): Promise<LatestReleaseResult>;
  onProxyChanged(): void;
}

export interface VerifiedUpdateOutcome {
  outcome: AgentCliUpdateVerificationOutcome;
  afterVersion: string | null;
}
