import { posix } from "node:path";
import type { AgentLaunchDefaults } from "../../shared/agent-launch-defaults";
import {
  AGENT_CLI_UPDATE_AGENTS,
  type AgentCliUpdateAgent,
  type AgentCliUpdateCheckInput,
  type AgentCliUpdateDiagnostic,
  type AgentCliUpdateErrorCategory,
  type AgentCliUpdateHostState,
  type AgentCliUpdateItem,
  type AgentCliUpdateRunAllInput,
  type AgentCliUpdateRunInput,
  type AgentCliUpdateRunResponse,
  type AgentCliUpdateSnapshot,
} from "../../shared/agent-cli-update";
import type { HostRecord, HostSnapshot } from "../../shared/contracts";
import { AgentCliUpdateGate, AsyncSemaphore, agentCliUpdateTargetKey } from "./agent-cli-update-gate";
import { buildSafeDiagnostic, type AgentCliUpdaterOptions, type AgentCliUpdaterResult } from "./updater-runner";
import type {
  AgentCliProbeProvider,
  AgentCliUpdatePlan,
  AgentCliUpdateRegistryEntry,
  DiscoveredAgentCli,
  LatestReleaseProvider,
} from "./types";

export interface AgentCliUpdateServiceOptions {
  hosts: () => readonly HostRecord[];
  isLocal: (host: HostRecord) => boolean;
  hostConnectionKey: (host: HostRecord) => string;
  probe: Pick<AgentCliProbeProvider, "probeHost" | "invalidateVersionCache" | "forgetHost">;
  latestRelease: Pick<LatestReleaseProvider, "getLatest">;
  registryEntry: (agent: AgentCliUpdateAgent) => AgentCliUpdateRegistryEntry | null | undefined;
  runner: (options: Omit<AgentCliUpdaterOptions, "remoteSpawner">) => Promise<AgentCliUpdaterResult>;
  launchDefaults?: () => AgentLaunchDefaults | Promise<AgentLaunchDefaults>;
  compareVersion: (left: string, right: string) => number | null | undefined;
  onLocalCliUpdated?: (agent: AgentCliUpdateAgent) => void | Promise<void>;
  now?: () => number;
}

export type AgentCliUpdateRunAllResult = AgentCliUpdateRunResponse & { hostId: string; agentId: AgentCliUpdateAgent };

const NORMAL_COOLDOWN_MS = 10 * 60_000;
const SHORT_COOLDOWN_MS = 10_000;
const LOCAL_CHECK_DELAY_MS = 15_000;
const REMOTE_CHECK_DELAY_MS = 10_000;
const PENDING_MESSAGE = "The update is staged and will take effect the next time the Agent CLI starts.";

interface Candidate {
  cli: DiscoveredAgentCli;
  item: AgentCliUpdateItem;
}

interface HostGeneration {
  host: HostRecord;
  readonly connectionKey: string;
  readonly executionKey: string;
  readonly generation: number;
  readonly isLocal: boolean;
  readonly abort: AbortController;
  candidates: Map<AgentCliUpdateAgent, Candidate>;
  runs: AgentCliUpdateHostState["runs"];
  searchPath?: string;
  checkedAt?: number;
  stale?: boolean;
  checking?: Promise<AgentCliUpdateSnapshot>;
}

type Discovery =
  | { kind: "found"; cli: DiscoveredAgentCli; searchPath?: string }
  | { kind: "missing" | "unavailable" | "overridden" };

function executionLocationKey(host: HostRecord, isLocal: boolean): string {
  if (isLocal) return "local";
  return JSON.stringify([
    "ssh",
    (host.username ?? "").trim(),
    (host.address ?? "").trim().toLowerCase(),
    host.sshPort ?? 22,
  ]);
}

function failed(category: AgentCliUpdateErrorCategory): AgentCliUpdateRunResponse {
  return { ok: false, outcome: "still-outdated", diagnostic: buildSafeDiagnostic({ category }) };
}

function isBusy(run: AgentCliUpdateHostState["runs"][AgentCliUpdateAgent]): boolean {
  return run?.phase === "queued" || run?.phase === "running";
}

function displayCommand(plan: AgentCliUpdatePlan): string {
  const command = plan.runnable ? plan.displayCommand : plan.command;
  return buildSafeDiagnostic({ command }).command ?? "";
}

function sameInstallation(before: DiscoveredAgentCli, after: DiscoveredAgentCli): boolean {
  if (after.programPath !== before.programPath) return false;
  if (after.canonicalTarget === before.canonicalTarget) return true;
  // A native launcher can advance its symlink to another version in the same
  // directory. Require both versioned binaries to agree with their probes.
  return Boolean(before.realPath && after.realPath &&
    posix.dirname(before.realPath) === posix.dirname(after.realPath) &&
    posix.basename(before.realPath) === before.installedVersion &&
    posix.basename(after.realPath) === after.installedVersion);
}

export class AgentCliUpdateService {
  private readonly gate = new AgentCliUpdateGate();
  private readonly generations = new Map<string, number>();
  private readonly contexts = new Map<string, HostGeneration>();
  private readonly slots = new Map<string, { semaphore: AsyncSemaphore; users: number }>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly online = new Set<string>();
  private readonly listeners = new Set<(snapshot: AgentCliUpdateSnapshot) => void>();
  private readonly activeRuns = new Set<Promise<unknown>>();
  private readonly now: () => number;
  private updatesInFlight = 0;
  private stopping = false;
  private disposed = false;

  constructor(private readonly options: AgentCliUpdateServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  getState(): AgentCliUpdateSnapshot {
    if (this.disposed) return { hosts: [] };
    return {
      hosts: this.options.hosts().map((host) => {
        const known = this.contexts.get(host.id);
        const context = known?.connectionKey === this.options.hostConnectionKey(host) ? known : undefined;
        const state: AgentCliUpdateHostState = {
          hostId: host.id,
          hostName: host.displayName,
          isLocal: this.options.isLocal(host),
          checking: Boolean(context?.checking),
          updates: context ? Array.from(context.candidates.values(), ({ item }) => ({ ...item })) : [],
          runs: context ? structuredClone(context.runs) : {},
        };
        if (context?.checkedAt !== undefined) state.checkedAt = new Date(context.checkedAt).toISOString();
        if (context?.stale) state.stale = true;
        return state;
      }),
    };
  }

  onChange(listener: (snapshot: AgentCliUpdateSnapshot) => void): () => void {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  onHostChanged(hostId: string): void {
    this.retire(hostId);
    this.emit();
  }

  onHostRemoved(hostId: string): void {
    this.onHostChanged(hostId);
  }

  observeHosts(snapshots: readonly HostSnapshot[]): void {
    if (this.disposed || this.stopping) return;
    const observed = new Set<string>();
    const present = new Set<string>();
    let retiredAny = false;
    for (const snapshot of snapshots) {
      const hostId = snapshot.host.id;
      present.add(hostId);
      const existing = this.contexts.get(hostId);
      const nextKey = this.options.hostConnectionKey(snapshot.host);
      if (existing && existing.connectionKey !== nextKey) {
        this.retire(hostId);
        retiredAny = true;
      }
      const context = this.currentHost(hostId);
      if (!context || nextKey !== context.connectionKey) continue;
      observed.add(hostId);
      const connected = snapshot.runtimeState === "online" || snapshot.runtimeState === "syncing";
      if (!connected) {
        this.online.delete(hostId);
        this.clearTimer(hostId);
      } else if (!this.online.has(hostId) && (snapshot.runtimeState === "online" || context.isLocal)) {
        this.online.add(hostId);
        const delay = context.isLocal ? LOCAL_CHECK_DELAY_MS : REMOTE_CHECK_DELAY_MS;
        const timer = setTimeout(() => {
          this.timers.delete(hostId);
          if (!this.isCurrent(context) || !this.online.has(hostId)) return;
          const force = Object.values(context.runs).some((run) => run.phase === "unknown");
          void this.check({ hostId, force });
        }, delay);
        timer.unref();
        this.timers.set(hostId, timer);
      }
    }
    for (const hostId of [...this.contexts.keys()]) {
      if (present.has(hostId)) continue;
      this.retire(hostId);
      retiredAny = true;
    }
    for (const hostId of [...this.online]) {
      if (observed.has(hostId)) continue;
      this.online.delete(hostId);
      this.clearTimer(hostId);
    }
    if (retiredAny) this.emit();
  }

  check(input: AgentCliUpdateCheckInput): Promise<AgentCliUpdateSnapshot> {
    if (this.stopping || this.disposed) return Promise.resolve(this.getState());
    const context = this.currentHost(input.hostId);
    if (!context) return Promise.resolve(this.getState());
    if (context.checking) return context.checking;
    const cooldown = input.shortCooldown ? SHORT_COOLDOWN_MS : NORMAL_COOLDOWN_MS;
    if (!input.force && context.checkedAt !== undefined && this.now() - context.checkedAt < cooldown) {
      return Promise.resolve(this.getState());
    }

    // Until discovery resolves its paths, any Agent may be an alias for a
    // target on this connection. Reserve the whole discovery pass against updates.
    const pending = this.gate.updateThroughGate(this.discoveryKey(context), async () => {
      if (!this.isCurrent(context)) return;
      try {
        await this.refresh(context, input.force === true);
      } catch {
        if (this.isCurrent(context)) this.markStale(context);
      }
    }).then(() => {
      if (this.isCurrent(context)) {
        context.checking = undefined;
        context.checkedAt = this.now();
        this.emit();
      }
      return this.getState();
    });
    context.checking = pending;
    this.emit();
    return pending;
  }

  runUpdate(input: AgentCliUpdateRunInput): Promise<AgentCliUpdateRunResponse> {
    if (this.stopping || this.disposed) return Promise.resolve(failed("command-failed"));
    const context = this.currentHost(input.hostId);
    const candidate = context?.candidates.get(input.agentId);
    if (!context || !candidate) return Promise.resolve(failed("not-found"));
    if (input.expectedInstallId !== undefined && candidate.item.installId !== input.expectedInstallId) {
      return Promise.resolve(failed("install-changed"));
    }
    if (!candidate.item.runnable) return Promise.resolve(failed("manual-only"));
    const previousRun = context.runs[input.agentId];
    if (isBusy(previousRun) || previousRun?.phase === "pending-restart") {
      return Promise.resolve(failed("command-failed"));
    }
    context.runs[input.agentId] = { phase: "queued", installId: candidate.item.installId };
    this.updatesInFlight += 1;
    const targetKey = agentCliUpdateTargetKey(context.executionKey, candidate.cli.canonicalTarget);
    const pending = this.gate.updateThroughGate(targetKey, async () => {
      if (!this.isCurrent(context)) return failed("install-changed");
      return this.gate.checkThroughGate(this.discoveryKey(context), async () => {
        try {
          return await this.withSlot(context, () => this.execute(context, candidate, previousRun?.phase === "unknown"));
        } catch {
          if (!this.isCurrent(context)) return failed("install-changed");
          return this.recordResult(context, candidate, failed("command-failed"));
        }
      });
    }).finally(() => {
      this.activeRuns.delete(pending);
      this.updatesInFlight -= 1;
      this.emit();
    });
    this.activeRuns.add(pending);
    this.emit();
    return pending;
  }

  runAll(input: AgentCliUpdateRunAllInput = {}): Promise<AgentCliUpdateRunAllResult[]> {
    const requests: AgentCliUpdateRunInput[] = [];
    for (const host of this.getState().hosts) {
      if (input.hostId !== undefined && input.hostId !== host.hostId) continue;
      for (const item of host.updates) {
        const run = host.runs[item.agent];
        if (item.runnable && !isBusy(run) && run?.phase !== "pending-restart") {
          requests.push({ hostId: host.hostId, agentId: item.agent, expectedInstallId: item.installId });
        }
      }
    }
    return Promise.all(requests.map(async ({ hostId, agentId, expectedInstallId }) => ({
      hostId, agentId, ...await this.runUpdate({ hostId, agentId, expectedInstallId }),
    })));
  }

  activeUpdateCount(): number {
    return this.updatesInFlight;
  }

  async stop(timeoutMs = 5_000): Promise<void> {
    if (this.disposed) return;
    this.stopping = true;
    for (const hostId of [...this.contexts.keys()]) this.retire(hostId);
    for (const hostId of [...this.timers.keys()]) this.clearTimer(hostId);
    this.online.clear();
    const inflight = [...this.activeRuns];
    if (inflight.length > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled(inflight),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }
    this.dispose();
  }

  dispose(): void {
    if (this.disposed) return;
    this.stopping = true;
    this.disposed = true;
    for (const hostId of [...this.contexts.keys()]) this.retire(hostId);
    for (const hostId of [...this.timers.keys()]) this.clearTimer(hostId);
    this.online.clear();
    this.listeners.clear();
  }

  private discoveryKey(context: HostGeneration): string {
    return JSON.stringify([context.connectionKey]);
  }

  private currentHost(hostId: string): HostGeneration | undefined {
    if (this.disposed || this.stopping) return;
    const host = this.options.hosts().find((entry) => entry.id === hostId);
    const previous = this.contexts.get(hostId);
    if (!host) {
      if (previous) this.retire(hostId);
      return;
    }
    const connectionKey = this.options.hostConnectionKey(host);
    if (previous?.connectionKey === connectionKey) {
      previous.host = host;
      return previous;
    }
    if (previous) this.retire(hostId);
    const isLocal = this.options.isLocal(host);
    const context: HostGeneration = {
      host, connectionKey,
      executionKey: executionLocationKey(host, isLocal),
      generation: this.generations.get(hostId) ?? 0,
      isLocal,
      abort: new AbortController(),
      candidates: new Map(),
      runs: {},
    };
    this.contexts.set(hostId, context);
    return context;
  }

  private isCurrent(context: HostGeneration): boolean {
    const hostId = context.host.id;
    if (this.disposed || this.stopping || this.contexts.get(hostId) !== context ||
        (this.generations.get(hostId) ?? 0) !== context.generation) return false;
    const host = this.options.hosts().find((entry) => entry.id === hostId);
    return Boolean(host && this.options.hostConnectionKey(host) === context.connectionKey);
  }

  private retire(hostId: string): void {
    this.generations.set(hostId, (this.generations.get(hostId) ?? 0) + 1);
    this.clearTimer(hostId);
    this.online.delete(hostId);
    const context = this.contexts.get(hostId);
    this.contexts.delete(hostId);
    if (!context) return;
    context.abort.abort();
    this.options.probe.forgetHost(context.connectionKey);
  }

  private clearTimer(hostId: string): void {
    clearTimeout(this.timers.get(hostId));
    this.timers.delete(hostId);
  }

  private emit(): void {
    if (this.disposed || !this.listeners.size) return;
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      try { listener(snapshot); } catch { /* A subscriber cannot interrupt the update. */ }
    }
  }

  private async overrides(): Promise<ReadonlySet<AgentCliUpdateAgent>> {
    const defaults = await this.options.launchDefaults?.();
    return new Set(AGENT_CLI_UPDATE_AGENTS.filter((agent) => Boolean(defaults?.agents[agent]?.commandOverride?.trim())));
  }

  private async refresh(context: HostGeneration, force: boolean): Promise<void> {
    const skipAgents = await this.overrides();
    if (!this.isCurrent(context)) return;
    const knownRuns = context.runs;
    const recheckVersions = new Set(AGENT_CLI_UPDATE_AGENTS.filter((agent) => force || knownRuns[agent]?.phase === "unknown"));
    const result = await this.options.probe.probeHost(context.host, context.connectionKey, {
      isLocal: context.isLocal, skipAgents, recheckVersions,
    }).catch(() => undefined);
    if (!this.isCurrent(context)) return;
    if (!result || result.error || result.hostId !== context.host.id || result.connectionKey !== context.connectionKey) {
      this.markStale(context, skipAgents);
      return;
    }
    if (result.searchPath) context.searchPath = result.searchPath;
    const previous = context.candidates;
    const candidates = new Map<AgentCliUpdateAgent, Candidate>();
    let stale = false;
    const results = await Promise.all(result.discovered.map(async (cli): Promise<Candidate | undefined> => {
      if (skipAgents.has(cli.agent)) return;
      const entry = this.options.registryEntry(cli.agent);
      const prior = previous.get(cli.agent);
      const same = prior?.cli.installId === cli.installId ? prior : undefined;
      if (!entry || !cli.installedVersion || cli.versionReadFailed) {
        if (cli.versionReadFailed) {
          stale = true;
          if (same) return { cli, item: { ...same.item, stale: true } };
        }
        return;
      }
      const latest = await this.options.latestRelease.getLatest(entry.latestSource(cli.installedVersion), { bypassCooldown: force })
        .catch(() => ({ version: null, stale: true }));
      stale ||= latest.stale;
      const version = latest.stale ? same?.item.latestVersion ?? latest.version : latest.version;
      if (!version || !this.behind(cli.installedVersion, version)) return;
      const plan = this.plan(context, entry, cli);
      return {
        cli,
        item: {
          hostId: context.host.id, agent: cli.agent, installId: cli.installId,
          installedVersion: cli.installedVersion, latestVersion: version,
          runnable: plan.runnable, command: displayCommand(plan), channel: plan.channel,
          ...(latest.stale ? { stale: true } : {}),
        },
      };
    }));
    if (!this.isCurrent(context)) return;
    for (const candidate of results) {
      if (candidate) candidates.set(candidate.cli.agent, candidate);
    }
    context.candidates = candidates;
    context.stale = stale;
    this.reconcileRuns(context, result.discovered, skipAgents, previous);
  }

  private reconcileRuns(
    context: HostGeneration,
    discovered: readonly DiscoveredAgentCli[],
    skipped: ReadonlySet<AgentCliUpdateAgent>,
    previous: ReadonlyMap<AgentCliUpdateAgent, Candidate>,
  ): void {
    for (const agent of AGENT_CLI_UPDATE_AGENTS) {
      const run = context.runs[agent];
      if (!run || isBusy(run)) continue;
      const cli = discovered.find((entry) => entry.agent === agent);
      const prior = previous.get(agent);
      if (!cli || skipped.has(agent) || (cli.installId !== run.installId && (!prior || !sameInstallation(prior.cli, cli)))) {
        delete context.runs[agent];
        continue;
      }
      if (!cli.installedVersion || cli.versionReadFailed) continue;
      const candidate = context.candidates.get(agent);
      const latest = candidate?.item.latestVersion ?? prior?.item.latestVersion;
      const comparison = latest ? this.options.compareVersion(cli.installedVersion, latest) : undefined;
      if (comparison == null || !Number.isFinite(comparison)) continue;
      if (comparison >= 0) {
        delete context.runs[agent];
        if (run.phase === "unknown" || run.phase === "pending-restart") this.refreshLocalCatalog(context, agent);
      } else if (run.phase === "unknown" && candidate) {
        this.recordResult(context, candidate, failed("still-outdated"));
      }
    }
  }

  private markStale(context: HostGeneration, skipped?: ReadonlySet<AgentCliUpdateAgent>): void {
    context.stale = true;
    for (const [agent, candidate] of context.candidates) {
      if (skipped?.has(agent)) {
        context.candidates.delete(agent);
        if (!isBusy(context.runs[agent])) delete context.runs[agent];
      }
      else context.candidates.set(agent, { ...candidate, item: { ...candidate.item, stale: true } });
    }
  }

  private behind(installed: string, latest: string): boolean {
    const comparison = this.options.compareVersion(installed, latest);
    return comparison != null && comparison < 0;
  }

  private plan(context: HostGeneration, entry: AgentCliUpdateRegistryEntry, cli: DiscoveredAgentCli): AgentCliUpdatePlan {
    return entry.planUpdate({
      installedVersion: cli.installedVersion!,
      programPath: cli.programPath,
      realPath: cli.realPath,
      platform: context.isLocal ? process.platform : "linux",
    });
  }

  private async withSlot<T>(context: HostGeneration, work: () => Promise<T>): Promise<T> {
    let pool = this.slots.get(context.executionKey);
    if (!pool) {
      pool = { semaphore: new AsyncSemaphore(), users: 0 };
      this.slots.set(context.executionKey, pool);
    }
    pool.users += 1;
    let release: (() => void) | undefined;
    try {
      release = await pool.semaphore.acquire(context.abort.signal);
      context.abort.signal.throwIfAborted();
      return await work();
    } finally {
      release?.();
      pool.users -= 1;
      if (!pool.users) this.slots.delete(context.executionKey);
    }
  }

  private invalidateExecutionCache(context: HostGeneration, canonicalTarget: string): void {
    this.options.probe.invalidateVersionCache(context.connectionKey, canonicalTarget);
    for (const other of this.contexts.values()) {
      if (other !== context && other.executionKey === context.executionKey) {
        this.options.probe.invalidateVersionCache(other.connectionKey, canonicalTarget);
      }
    }
  }

  private async probeOne(context: HostGeneration, agent: AgentCliUpdateAgent): Promise<Discovery> {
    try {
      const skipAgents = await this.overrides();
      if (!this.isCurrent(context)) return { kind: "unavailable" };
      if (skipAgents.has(agent)) return { kind: "overridden" };
      const result = await this.options.probe.probeHost(context.host, context.connectionKey, {
        agents: [agent], recheckVersions: new Set([agent]), skipAgents, isLocal: context.isLocal,
      });
      if (result.error || result.hostId !== context.host.id || result.connectionKey !== context.connectionKey) {
        return { kind: "unavailable" };
      }
      if (result.searchPath) context.searchPath = result.searchPath;
      const cli = result.discovered.find((entry) => entry.agent === agent);
      return cli ? { kind: "found", cli, ...(result.searchPath ? { searchPath: result.searchPath } : {}) } : { kind: "missing" };
    } catch {
      return { kind: "unavailable" };
    }
  }

  private async execute(context: HostGeneration, candidate: Candidate, wasUnknown: boolean): Promise<AgentCliUpdateRunResponse> {
    if (!this.isCurrent(context)) return failed("install-changed");
    const refreshed = context.candidates.get(candidate.item.agent);
    if (refreshed && refreshed.item.installId !== candidate.item.installId) {
      delete context.runs[candidate.item.agent];
      return failed("install-changed");
    }
    candidate = refreshed ?? candidate;
    const { item, cli } = candidate;
    const record = (result: AgentCliUpdateRunResponse) => this.recordResult(context, candidate, result);
    const unknown = (diagnostic: AgentCliUpdateDiagnostic = buildSafeDiagnostic({ category: "command-failed" })) =>
      record({ ok: false, outcome: "unknown", diagnostic });
    const before = await this.probeOne(context, item.agent);
    if (!this.isCurrent(context)) return failed("install-changed");
    if (before.kind === "unavailable") return wasUnknown ? unknown() : record(failed("command-failed"));
    if (before.kind === "overridden") return record(failed("manual-only"));
    if (before.kind !== "found" || before.cli.installId !== item.installId || before.cli.canonicalTarget !== cli.canonicalTarget) {
      return record(failed("install-changed"));
    }
    if (!before.cli.installedVersion || before.cli.versionReadFailed) return wasUnknown ? unknown() : record(failed("command-failed"));
    const beforeComparison = this.options.compareVersion(before.cli.installedVersion, item.latestVersion);
    if (beforeComparison == null || !Number.isFinite(beforeComparison)) return unknown();
    if (beforeComparison >= 0) {
      const result = record({ ok: true, outcome: "applied" });
      if (wasUnknown) this.refreshLocalCatalog(context, item.agent);
      return result;
    }

    const entry = this.options.registryEntry(item.agent);
    if (!entry) return record(failed("manual-only"));
    const plan = this.plan(context, entry, before.cli);
    if (!plan.runnable) return record(failed("manual-only"));
    // plan.args holds only the subcommand arguments; execute the verified launcher path.
    const argv = [before.cli.programPath, ...plan.args];
    const extraPath = before.searchPath ?? context.searchPath;
    context.runs[item.agent] = { phase: "running", installId: item.installId, startedAt: this.timestamp() };
    this.emit();
    const run = await this.options.runner({
      host: context.host, isLocal: context.isLocal, argv,
      displayCommand: plan.displayCommand,
      ...(extraPath ? { extraPath } : {}),
      ...(!context.isLocal ? { lockKey: cli.canonicalTarget } : {}),
      signal: context.abort.signal,
    }).catch((): AgentCliUpdaterResult => ({ ok: false, disconnected: false, exitCode: null, output: "" }));
    if (!this.isCurrent(context)) return failed("install-changed");
    this.invalidateExecutionCache(context, cli.canonicalTarget);
    if (run.disconnected) return unknown(this.safeRunnerDiagnostic(run, "disconnected"));

    const after = await this.probeOne(context, item.agent);
    if (!this.isCurrent(context)) return failed("install-changed");
    if (after.kind !== "found" || !sameInstallation(before.cli, after.cli)) {
      return unknown(this.safeRunnerDiagnostic(run, after.kind === "unavailable" ? "command-failed" : "install-changed"));
    }
    if (!after.cli.installedVersion || after.cli.versionReadFailed) return unknown(this.safeRunnerDiagnostic(run, "command-failed"));
    const comparison = this.options.compareVersion(after.cli.installedVersion, item.latestVersion);
    if (comparison == null || !Number.isFinite(comparison)) return unknown();
    if (comparison >= 0) {
      const result = record({ ok: true, outcome: "applied" });
      this.refreshLocalCatalog(context, item.agent);
      return result;
    }
    if (run.ok && (plan.deferredRestart || entry.deferredRestart || entry.detectDeferredRestart?.(run.output))) {
      return record({ ok: true, outcome: "pending-restart", message: PENDING_MESSAGE });
    }
    return record({
      ok: false, outcome: "still-outdated",
      diagnostic: this.safeRunnerDiagnostic(run, run.ok ? "still-outdated" : undefined, plan.displayCommand),
    });
  }

  private refreshLocalCatalog(context: HostGeneration, agent: AgentCliUpdateAgent): void {
    if (!context.isLocal || !this.options.onLocalCliUpdated) return;
    void Promise.resolve().then(() => {
      if (this.isCurrent(context)) return this.options.onLocalCliUpdated?.(agent);
    }).catch(() => undefined);
  }

  private safeRunnerDiagnostic(
    run: AgentCliUpdaterResult,
    category?: AgentCliUpdateErrorCategory,
    command?: string,
  ): AgentCliUpdateDiagnostic {
    return buildSafeDiagnostic({
      category: category ?? run.diagnostic?.category,
      command: run.diagnostic?.command ?? command,
      output: run.diagnostic?.lines.join("\n"),
    });
  }

  private recordResult(context: HostGeneration, candidate: Candidate, result: AgentCliUpdateRunResponse): AgentCliUpdateRunResponse {
    if (!this.isCurrent(context)) return failed("install-changed");
    const { agent, installId } = candidate.item;
    if (result.outcome === "applied") {
      context.candidates.delete(agent);
      delete context.runs[agent];
    } else if (result.outcome === "pending-restart") {
      context.runs[agent] = { phase: "pending-restart", installId, finishedAt: this.timestamp(), message: PENDING_MESSAGE };
    } else {
      context.runs[agent] = {
        phase: result.outcome === "unknown" ? "unknown" : "failed",
        installId, finishedAt: this.timestamp(), diagnostic: result.diagnostic!,
      };
    }
    return result;
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }
}
