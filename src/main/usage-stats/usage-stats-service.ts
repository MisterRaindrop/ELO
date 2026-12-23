import type { AppSnapshot, HostSnapshot } from "../../shared/contracts";
import { isLocalHost } from "../../shared/session-keeper";
import {
  localUsageSource,
  usageProviders,
  type UsageProvider,
  type UsageProviderInput,
  type UsageReportQuery,
  type UsageScanErrorCode,
  type UsageScanInput,
  type UsageStatsReport,
} from "../../shared/usage-stats";
import { RemoteCommandError, type RemoteCommandRunner } from "../remote";
import type { UsageCounters } from "./usage-counters";
import { buildUsageReport, localDay, type UsageReportSource } from "./usage-report";
import { scanUsageLocally } from "./usage-scan-local";
import {
  USAGE_SCAN_VERSION,
  type UsageScanFile,
  type UsageScanRequest,
  type UsageScanResponse,
} from "./usage-scan-protocol";
import { usageScanScript } from "./usage-scan-script";
import type { UsageSource, UsageStatsStore } from "./usage-stats-store";

export interface UsageStatsServiceOptions {
  store: UsageStatsStore;
  counters: UsageCounters;
  snapshot: () => AppSnapshot;
  /** Runs the read-only scan on a host (over ssh). */
  runner: RemoteCommandRunner;
  /** The OS user this Mac's host record names: that host is this Mac, read directly instead. */
  localUser?: string;
  /** One round on this Mac; the TypeScript scanner by default. */
  localScan?: (request: UsageScanRequest) => Promise<UsageScanResponse>;
  now?: () => number;
  /** Hosts scanned at the same time. */
  hostConcurrency?: number;
  /** All rounds on one host (or this Mac) together. */
  sourceTimeoutMs?: number;
  /** One round's run-time budget on the host. */
  roundSeconds?: number;
  maxRounds?: number;
  /** One round's output budget (the ssh answer). */
  maxBytes?: number;
  /** Opening the page scans again when the last scan is older than this. */
  staleMs?: number;
}

const DEFAULTS = {
  hostConcurrency: 3,
  sourceTimeoutMs: 120_000,
  roundSeconds: 25,
  maxRounds: 6,
  maxBytes: 6_000_000,
  staleMs: 5 * 60_000,
};
/** Time ssh needs around a round (connecting, starting Python), on top of the round's own budget. */
const SSH_GRACE_SECONDS = 20;

/** A host's key in the cache and the report; never "local", whatever id the host was given. */
export const hostUsageSource = (hostId: string): string => `host:${hostId}`;

class UsageScanFailure extends Error {
  constructor(readonly code: UsageScanErrorCode, detail?: string) {
    super(detail ?? code);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** A round's answer, checked field by field: a host's output is data, never trusted to have a shape. */
export function readUsageScanResponse(value: unknown): UsageScanResponse {
  const bad = (): never => { throw new UsageScanFailure("bad-output"); };
  if (!isRecord(value) || value.v !== USAGE_SCAN_VERSION || !Array.isArray(value.t) || !Array.isArray(value.f) || !Array.isArray(value.g)) bad();
  const response = value as Record<string, unknown>;
  const strings = (response.t as unknown[]).map((item) => (typeof item === "string" ? item : bad()));
  const files = (response.f as unknown[]).map((raw): UsageScanFile => {
    if (!isRecord(raw) || typeof raw.p !== "string" || (raw.a !== "claude" && raw.a !== "codex" && raw.a !== "google") || typeof raw.i !== "string"
      || !finite(raw.s) || !finite(raw.m) || !finite(raw.from) || !finite(raw.o) || typeof raw.ev !== "string"
      || typeof raw.e !== "boolean" || !Array.isArray(raw.r) || !Array.isArray(raw.pr)) return bad();
    const width = raw.a === "claude" ? 10 : 11;
    for (const tuple of raw.r as unknown[]) {
      if (!Array.isArray(tuple) || tuple.length !== width || !(tuple[0] === null || typeof tuple[0] === "string")
        || !(tuple[1] === null || finite(tuple[1])) || !tuple.slice(2).every(finite)) bad();
    }
    for (const item of raw.pr as unknown[]) if (!Array.isArray(item) || typeof item[0] !== "string" || !finite(item[1])) bad();
    return { ...(raw as unknown as UsageScanFile), c: isRecord(raw.c) ? raw.c as unknown as UsageScanFile["c"] : null };
  });
  const gone = (response.g as unknown[]).map((item) => (finite(item) ? item : bad()));
  return { v: USAGE_SCAN_VERSION, t: strings, f: files, g: gone, x: response.x === true, w: response.w === true, n: finite(response.n) ? response.n : 0, u: finite(response.u) ? response.u : 0 };
}

function scanFailure(error: unknown): UsageScanFailure {
  if (error instanceof UsageScanFailure) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof RemoteCommandError && error.exitCode === 127) return new UsageScanFailure("no-python");
  if (/timed out/iu.test(message)) return new UsageScanFailure("timeout", message);
  return new UsageScanFailure("failed", message.slice(0, 300));
}

/**
 * 统计和使用情况: scans Claude Code's and Codex's records on this Mac (in Node) and on every
 * configured host (a read-only Python script over ssh), keeps what it read in the usage cache and
 * builds the page's report. One scan at a time; hosts a few at a time, each with its own time
 * limit; a host that fails keeps its last numbers and shows its own error.
 */
export class UsageStatsService {
  private readonly options: UsageStatsServiceOptions & typeof DEFAULTS;
  private readonly now: () => number;
  private running: Promise<void> | undefined;
  private again = false;
  private lastRunAt: number | null = null;
  private loading: Promise<void> | undefined;
  private version = 0;
  private memo: { key: string; report: UsageStatsReport } | undefined;

  constructor(options: UsageStatsServiceOptions) {
    this.options = { ...DEFAULTS, ...options };
    this.now = options.now ?? Date.now;
  }

  private ready(): Promise<void> {
    this.loading ??= Promise.all([this.options.store.load(), this.options.counters.load()]).then(() => undefined);
    return this.loading;
  }

  private hosts(): HostSnapshot[] {
    return this.options.snapshot().hosts.filter((entry) => !isLocalHost(entry.host, this.options.localUser));
  }

  private enabled(): UsageProvider[] {
    const { providers } = this.options.counters.current();
    return usageProviders.filter((provider) => providers[provider]);
  }

  async report(query: UsageReportQuery = {}): Promise<UsageStatsReport> {
    await this.ready();
    const counters = this.options.counters.current();
    const sources: UsageReportSource[] = [
      { key: localUsageSource, label: "", local: true, source: this.options.store.peek(localUsageSource) },
      ...this.hosts().map((entry) => ({ key: hostUsageSource(entry.host.id), label: entry.host.displayName, local: false, source: this.options.store.peek(hostUsageSource(entry.host.id)) })),
    ];
    const range = query.range ?? "all";
    const now = this.now();
    const key = JSON.stringify([this.version, range, localDay(now), Math.floor(now / 60_000), counters.providers, counters.trackedSince, sources.map((source) => [source.key, source.label])]);
    if (this.memo?.key !== key) {
      this.memo = {
        key,
        report: buildUsageReport({ sources, range, now, enabled: counters.providers, trackedSince: counters.trackedSince, sessionsStarted: 0, workingMs: 0, scanning: false }),
      };
    }
    return {
      ...this.memo.report,
      sessionsStarted: counters.sessionsStarted,
      workingMs: Math.max(this.memo.report.workingMs, counters.workingMs),
      scanning: this.running !== undefined,
    };
  }

  /** Starts a scan when asked to (`force`) or when the last one is old, and answers at once. */
  async scan(input: UsageScanInput = {}): Promise<UsageStatsReport> {
    await this.ready();
    const force = input?.force === true;
    if (this.running) {
      if (force) this.again = true;
    } else if (force || this.isStale()) {
      this.running = this.run()
        .catch((error) => console.error("使用统计扫描失败", error))
        .finally(() => { this.running = undefined; });
    }
    return this.report(input);
  }

  /** Resolves when no scan is running (tests, and quitting). */
  async whenIdle(): Promise<void> {
    while (this.running) await this.running;
  }

  async setProvider(input: UsageProviderInput): Promise<UsageStatsReport> {
    if (!isRecord(input) || !usageProviders.includes(input.provider) || typeof input.enabled !== "boolean") throw new Error("无效的统计设置");
    await this.ready();
    await this.options.counters.setProvider(input.provider, input.enabled);
    this.version++;
    // Turned on: read it now. Turned off: it is no longer read, and its numbers leave the page.
    return input.enabled ? this.scan({ force: true, range: input.range }) : this.report(input);
  }

  sessionStarted(): void {
    this.options.counters.sessionStarted();
  }

  observe(snapshot: AppSnapshot): void {
    this.options.counters.observe(snapshot);
  }

  private isStale(): boolean {
    if (this.lastRunAt === null || this.now() - this.lastRunAt > this.options.staleMs) return true;
    // A host added since the last scan has never been read.
    return this.hosts().some((entry) => {
      const status = this.options.store.peek(hostUsageSource(entry.host.id))?.status;
      return !status?.lastScanAt && !status?.error;
    });
  }

  private async run(): Promise<void> {
    do {
      this.again = false;
      const agents = this.enabled();
      const hosts = this.hosts();
      this.options.store.retain(new Set([localUsageSource, ...hosts.map((entry) => hostUsageSource(entry.host.id))]));
      if (agents.length > 0) {
        const local = this.scanSource(localUsageSource, agents, (request) => (this.options.localScan ?? scanUsageLocally)(request));
        const queue = [...hosts];
        const worker = async (): Promise<void> => {
          for (let entry = queue.shift(); entry; entry = queue.shift()) await this.scanHost(entry, agents);
        };
        await Promise.all([local, ...Array.from({ length: Math.max(1, this.options.hostConcurrency) }, worker)]);
        await this.options.store.save().catch((error) => console.error("使用统计缓存保存失败", error));
      }
      this.lastRunAt = this.now();
      this.version++;
    } while (this.again);
  }

  private scanHost(entry: HostSnapshot, agents: UsageProvider[]): Promise<void> {
    const key = hostUsageSource(entry.host.id);
    const source = this.options.store.source(key);
    // A host Moshi cannot reach now is not tried: its last numbers stay, with the reason.
    if (entry.runtimeState === "disconnected" || entry.runtimeState === "offline") {
      this.fail(source, new UsageScanFailure(entry.runtimeState));
      return Promise.resolve();
    }
    return this.scanSource(key, agents, async (request) => {
            // -I: nothing is imported from the host's working directory or user site, PYTHON* is ignored; -B: no bytecode is written.
      const result = await this.options.runner.run(entry.host, ["python3", "-I", "-B", "-c", usageScanScript], {
        stdin: JSON.stringify(request),
        timeoutMs: (request.seconds + SSH_GRACE_SECONDS) * 1000,
      });
      const line = result.stdout.trim().split("\n").pop() ?? "";
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { throw new UsageScanFailure("bad-output"); }
      return parsed as UsageScanResponse;
    });
  }

  private fail(source: UsageSource, failure: UsageScanFailure): void {
    source.status = {
      ...source.status,
      error: { code: failure.code, ...(failure.message !== failure.code ? { detail: failure.message } : {}), at: this.now() },
    };
    this.version++;
  }

  /** Rounds until the source is read to the end, its time is up, or a round moves nothing forward. */
  private async scanSource(key: string, agents: UsageProvider[], round: (request: UsageScanRequest) => Promise<UsageScanResponse>): Promise<void> {
    const source = this.options.store.source(key);
    const started = this.now();
    let partial = true;
    let succeeded = false;
    try {
      for (let index = 0; index < this.options.maxRounds; index++) {
        const remaining = (this.options.sourceTimeoutMs - (this.now() - started)) / 1000 - SSH_GRACE_SECONDS;
        const seconds = Math.min(this.options.roundSeconds, Math.floor(remaining));
        if (seconds < 3) {
          if (!succeeded) throw new UsageScanFailure("timeout");
          break;
        }
        const known = source.known(agents);
        const response = readUsageScanResponse(await round({ v: USAGE_SCAN_VERSION, agents, seconds, maxBytes: this.options.maxBytes, known }));
        const progressed = source.apply(response, known);
        succeeded = true;
        partial = response.x;
        this.version++;
        if (!partial || !progressed) break;
      }
      source.status = { lastScanAt: this.now(), partial };
    } catch (error) {
      const failure = scanFailure(error);
      if (succeeded) source.status = { ...source.status, lastScanAt: this.now(), partial: true };
      this.fail(source, failure);
    }
  }
}
