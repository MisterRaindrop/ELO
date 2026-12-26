import type { SnapshotBaseline, SnapshotDelta, SnapshotDomainDelta } from "../../shared/snapshot-delta";
import { waitWithSignal } from "../wait-with-signal";
import { isDeepStrictEqual } from "node:util";
import type {
  AppSnapshot,
  BoardStageRecord,
  HostRecord,
  HostSnapshot,
  Language,
  SessionRecord,
  TaskRecord,
} from "../../shared/contracts";
import { defaultBoardStages } from "../../shared/contracts";

export interface TaskReader {
  list(): Promise<TaskRecord[]>;
}

export interface HostReader {
  list(): Promise<HostRecord[]>;
}

export interface SessionGateway {
  snapshot(host: HostRecord, signal: AbortSignal): Promise<SessionRecord[]>;
}

export interface ManualSessionReader {
  list(): Promise<SessionRecord[]>;
}

export interface HiddenSessionReader {
  list(): Promise<string[]>;
}

export interface BoardStageReader {
  list(): Promise<BoardStageRecord[]>;
}

export type SnapshotListener = (snapshot: AppSnapshot) => void;

export interface SnapshotCoordinatorOptions {
  hostSyncTimeoutMs?: number;
  /** Overlays live per-host state (Moshi agent hooks) onto online sessions. */
  decorateSessions?: (hostId: string, sessions: SessionRecord[]) => SessionRecord[];
  /** A live status line per host (HostSnapshot.notice), read whenever a snapshot is made. */
  hostNotice?: (hostId: string) => string | undefined;
}

const defaultHostSyncTimeoutMs = 15_000;

// Only copy incoming records that actually changed. Readers may reuse and
// mutate their records, so published snapshots must not alias those objects.
function immutableCopy<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return Object.freeze(value.map(immutableCopy)) as T;
  return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, immutableCopy(item)]))) as T;
}

function shareRecords<T extends { id: string }>(previous: T[], incoming: T[]): T[] {
  if (previous === incoming) return previous;
  let byId: Map<string, T> | undefined;
  let next: T[] | undefined;
  for (let i = 0; i < incoming.length; i++) {
    const record = incoming[i];
    const old = previous[i]?.id === record.id ? previous[i]
      : (byId ??= new Map(previous.map((item) => [item.id, item]))).get(record.id);
    const shared = old && isDeepStrictEqual(old, record) ? old : immutableCopy(record);
    if (shared !== previous[i]) (next ??= previous.slice(0, i)).push(shared);
    else next?.push(shared);
  }
  if (!next && previous.length === incoming.length) return previous;
  return Object.freeze(next ?? previous.slice(0, incoming.length)) as T[];
}

function sameHost(a: HostSnapshot | undefined, b: HostSnapshot): boolean {
  return a?.host === b.host && a.sessions === b.sessions && a.runtimeState === b.runtimeState
    && a.error === b.error && a.notice === b.notice;
}

function domainDelta<T>(before: T[], after: T[], id: (item: T) => string,
  equal: (a: T | undefined, b: T) => boolean = (a, b) => a === b): SnapshotDomainDelta<T> | undefined {
  if (before === after) return;
  const reordered = before.length !== after.length || after.some((item, i) => id(item) !== id(before[i]));
  const byId = reordered ? new Map(before.map(item => [id(item), item])) : undefined;
  const changed = after.filter((item, i) => !equal(byId ? byId.get(id(item)) : before[i], item));
  if (reordered) return { changed, ids: after.map(id) };
  if (changed.length) return { changed };
}

/** Compare structurally shared snapshots, including when a slow reader skipped revisions. */
export function snapshotDelta(base: SnapshotBaseline, next: SnapshotBaseline): SnapshotDelta {
  const before = base.snapshot;
  const after = next.snapshot;
  const delta: SnapshotDelta = { baseRevision: base.revision, revision: next.revision };
  const hosts = domainDelta(before.hosts, after.hosts, item => item.host.id, sameHost);
  const tasks = domainDelta(before.tasks, after.tasks, item => item.id);
  const stages = domainDelta(before.stages, after.stages, item => item.id);
  if (hosts) delta.hosts = hosts;
  if (tasks) delta.tasks = tasks;
  if (stages) delta.stages = stages;
  if (before.language !== after.language) delta.language = after.language;
  return delta;
}

export class SnapshotCoordinator {
  private revision = 0;

  get businessRevision(): number { return this.revision; }

  private statusRefreshDisposed = false;
  private readonly statusTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private tasks: TaskRecord[] = immutableCopy([]);
  private hosts = new Map<string, HostSnapshot>();
  private language: Language;
  private readonly listeners = new Set<SnapshotListener>();
  private readonly businessListeners = new Set<SnapshotListener>();
  private published?: AppSnapshot;
  private cached?: AppSnapshot;
  private readonly hostCache = new Map<string, { source: HostSnapshot; value: HostSnapshot }>();
  private readonly revisions = { tasks: 0, stages: 0, hosts: 0, language: 0 };
  private taskBySession = new Map<string, string>();
  private readonly consecutiveFailures = new Map<string, number>();
  /** A probe may publish only while both its host configuration and probe order are current. */
  private readonly syncTokens = new Map<string, AbortController>();
  private readonly inFlightSyncs = new Map<string, Promise<HostSnapshot>>();
  private manualSessions: SessionRecord[] = [];
  private hiddenSessionIds = new Set<string>();
  private stages: BoardStageRecord[] = immutableCopy([...defaultBoardStages]);

  constructor(
    private readonly taskReader: TaskReader,
    private readonly hostReader: HostReader,
    private readonly sessionGateway: SessionGateway,
    language: Language = "en",
    private readonly manualSessionReader?: ManualSessionReader,
    private readonly hiddenSessionReader?: HiddenSessionReader,
    private readonly boardStageReader?: BoardStageReader,
    options: SnapshotCoordinatorOptions = {},
  ) {
    this.language = language;
    this.hostSyncTimeoutMs = options.hostSyncTimeoutMs ?? defaultHostSyncTimeoutMs;
    this.decorateSessions = options.decorateSessions ?? ((_hostId, sessions) => sessions);
    this.hostNotice = options.hostNotice ?? (() => undefined);
  }

  private readonly hostNotice: (hostId: string) => string | undefined;

  /** Send the current snapshot again (a notice changed). */
  publish(): void {
    this.emit();
  }

  scheduleStatusRefresh(hostId: string): void {
    if (this.statusRefreshDisposed || !this.hosts.has(hostId) || this.statusTimers.has(hostId)) return;
    this.statusTimers.set(hostId, setTimeout(() => {
      this.statusTimers.delete(hostId);
      this.refreshStatus(hostId);
    }, 75));
  }

  disposeStatusRefresh(): void {
    this.statusRefreshDisposed = true;
    for (const controller of this.syncTokens.values()) controller.abort();
    this.syncTokens.clear();
    for (const id of this.initialProbes.keys()) this.finishInitialProbe(id);
    for (const timer of this.statusTimers.values()) clearTimeout(timer);
    this.statusTimers.clear();
  }

  /** Apply cached live evidence without waiting for host discovery or an SSH request. */
  refreshStatus(hostId: string): void {
    const current = this.hosts.get(hostId);
    if (!current || current.runtimeState === "disconnected" || current.runtimeState === "offline") return;
    this.hosts.set(hostId, { ...current, sessions: this.decorateSessions(hostId, current.sessions) });
    this.emit();
  }

  private readonly decorateSessions: (hostId: string, sessions: SessionRecord[]) => SessionRecord[];

  private readonly hostSyncTimeoutMs: number;

  subscribe(listener: SnapshotListener, { businessOnly = false } = {}): () => void {
    const listeners = businessOnly ? this.businessListeners : this.listeners;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  /** These references are shared across in-process consumers and are read-only. */
  getSnapshot(): AppSnapshot {
    const previous = this.cached;
    let hosts: HostSnapshot[] | undefined;
    let index = 0;
    for (const [id, source] of this.hosts) {
      const notice = source.runtimeState === "disconnected" ? undefined : this.hostNotice(id) || undefined;
      const cached = this.hostCache.get(id);
      let value = cached?.value;
      if (!value || cached?.source !== source || value.notice !== notice) {
        const host = value && isDeepStrictEqual(value.host, source.host) ? value.host : immutableCopy(source.host);
        // A status decorator may edit and return the same array. Only a
        // notice-only read of the very same host revision can skip comparison.
        const sessions = cached && cached.source === source
          ? cached.value.sessions : shareRecords(value?.sessions ?? immutableCopy([]), source.sessions);
        const next = { ...source, host, sessions, ...(notice ? { notice } : {}) };
        if (!value || !sameHost(value, next) || value.lastSyncedAt !== next.lastSyncedAt) value = Object.freeze(next);
        this.hostCache.set(id, { source, value });
      }
      if (previous?.hosts[index] !== value) (hosts ??= previous?.hosts.slice(0, index) ?? []).push(value);
      else hosts?.push(value);
      index++;
    }
    if (this.hostCache.size !== this.hosts.size) {
      for (const id of this.hostCache.keys()) if (!this.hosts.has(id)) this.hostCache.delete(id);
    }
    if (!hosts && previous?.hosts.length !== index) hosts = previous?.hosts.slice(0, index) ?? [];
    if (!hosts && previous && previous.tasks === this.tasks && previous.stages === this.stages
      && previous.language === this.language) return previous;
    return this.cached = Object.freeze({
      tasks: this.tasks, stages: this.stages, language: this.language,
      hosts: hosts ? Object.freeze(hosts) as HostSnapshot[] : previous!.hosts,
    });
  }

  private setTasks(tasks: TaskRecord[]): void {
    const shared = shareRecords(this.tasks, tasks);
    if (shared === this.tasks) return;
    this.tasks = shared;
    this.taskBySession = new Map(tasks.filter((task) => task.sessionId).map((task) => [task.sessionId!, task.id]));
    this.reconcileTaskLinks();
  }

  private readonly initialProbes = new Map<string, Promise<void>>();
  private readonly initialResolvers = new Map<string, () => void>();

  private finishInitialProbe(id: string): void {
    this.initialProbes.delete(id);
    this.initialResolvers.get(id)?.();
    this.initialResolvers.delete(id);
  }

  private startInitialProbe(id: string): void {
    void this.syncHost(id).catch((error) => console.warn("Host initialization failed", id, error));
  }

  /** A probe resolves for either an online or an offline result. A remote
   * host still probing must not hold up work on other hosts. */
  get pendingInitialProbes(): ReadonlyMap<string, Promise<void>> {
    return this.initialProbes;
  }

  async initialize(waitForHost: (host: HostRecord) => boolean = () => true): Promise<AppSnapshot> {
    const [tasks, hosts, manualSessions, hiddenSessionIds, stages] = await Promise.all([
      this.taskReader.list(),
      this.hostReader.list(),
      this.manualSessionReader?.list() ?? Promise.resolve([]),
      this.hiddenSessionReader?.list() ?? Promise.resolve([]),
      this.boardStageReader?.list() ?? Promise.resolve(defaultBoardStages.map((stage) => ({ ...stage }))),
    ]);
    this.setTasks(tasks);
    this.manualSessions = manualSessions;
    this.hiddenSessionIds = new Set(hiddenSessionIds);
    this.stages = shareRecords(this.stages, stages);
    for (const controller of this.syncTokens.values()) controller.abort();
    this.syncTokens.clear();
    this.hosts = new Map(
      hosts.map((host) => [
        host.id,
        {
          host,
          runtimeState: host.autoConnect === false
            ? "disconnected" as const
            : "connecting" as const,
          sessions: this.withHostAvailability(host, this.mergeSessions(host.id, [])),
        },
      ]),
    );
    // Task-to-session links are durable business state. Restore them before
    // the first snapshot is rendered, even when the host is currently offline
    // and the initial transport probe never succeeds.
    this.reconcileTaskLinks();
    // Callers retain this promise even if a manual connection replaces the
    // initial request. Only the current sync token can complete the barrier.
    for (const id of this.initialProbes.keys()) this.finishInitialProbe(id);
    const required: Promise<void>[] = [];
    for (const host of hosts) {
      if (host.autoConnect === false) continue;
      const probe = new Promise<void>((resolve) => this.initialResolvers.set(host.id, resolve));
      this.initialProbes.set(host.id, probe);
      if (waitForHost(host)) required.push(probe);
    }
    this.emit();
    for (const id of this.initialProbes.keys()) {
      if (!this.syncTokens.has(id)) this.startInitialProbe(id);
    }
    await Promise.all(required);
    return this.getSnapshot();
  }

  async reloadTasks(): Promise<AppSnapshot> {
    this.setTasks(await this.taskReader.list());
    this.emit();
    return this.getSnapshot();
  }

  async reloadStages(): Promise<AppSnapshot> {
    this.stages = shareRecords(this.stages, await this.boardStageReader?.list() ?? [...defaultBoardStages]);
    this.emit();
    return this.getSnapshot();
  }

  async reloadManualSessions(): Promise<AppSnapshot> {
    this.manualSessions = (await this.manualSessionReader?.list()) ?? [];
    for (const [hostId, snapshot] of this.hosts) {
      const remoteSessions = snapshot.sessions.filter(
        (session) => session.provider === "ccmux",
      );
      this.hosts.set(hostId, {
        ...snapshot,
        sessions: this.withHostAvailability(
          snapshot.host,
          snapshot.runtimeState === "online"
            ? this.decorateSessions(hostId, this.mergeSessions(hostId, remoteSessions))
            : this.mergeSessions(hostId, remoteSessions),
        ),
      });
    }
    this.reconcileTaskLinks();
    this.emit();
    return this.getSnapshot();
  }

  async reloadHiddenSessions(): Promise<AppSnapshot> {
    this.hiddenSessionIds = new Set((await this.hiddenSessionReader?.list()) ?? []);
    for (const [hostId, snapshot] of this.hosts) {
      this.hosts.set(hostId, {
        ...snapshot,
        sessions: this.withHostAvailability(
          snapshot.host,
          this.mergeSessions(hostId, snapshot.sessions),
        ),
      });
    }
    this.reconcileTaskLinks();
    this.emit();
    return this.getSnapshot();
  }

  async reloadHosts(): Promise<AppSnapshot> {
    const hosts = await this.hostReader.list();
    const next = new Map<string, HostSnapshot>();
    for (const host of hosts) {
      const existing = this.hosts.get(host.id);
      next.set(
        host.id,
        existing
          ? host.autoConnect === false
            ? {
                ...existing,
                host,
                runtimeState: "disconnected",
                sessions: existing.sessions.map((session) => ({
                  ...session,
                  runtimeState: "unavailable",
                })),
                error: undefined,
              }
            : {
                ...existing,
                host,
                runtimeState: existing.runtimeState === "disconnected"
                  ? "connecting"
                  : existing.runtimeState,
                error: existing.runtimeState === "disconnected" ? undefined : existing.error,
              }
          : {
              host,
              runtimeState: host.autoConnect === false ? "disconnected" : "connecting",
              sessions: this.withHostAvailability(host, this.mergeSessions(host.id, [])),
            },
      );
    }
    for (const [hostId, timer] of this.statusTimers) {
      if (!next.has(hostId) || next.get(hostId)?.host.autoConnect === false) {
        clearTimeout(timer);
        this.statusTimers.delete(hostId);
      }
    }
    for (const [id, controller] of this.syncTokens) {
      if (!next.has(id) || !isDeepStrictEqual(next.get(id)?.host, this.hosts.get(id)?.host)) {
        this.syncTokens.delete(id);
        controller.abort();
      }
    }
    for (const id of this.consecutiveFailures.keys()) if (!next.has(id)) this.consecutiveFailures.delete(id);
    this.hosts = next;
    this.emit();
    for (const id of this.initialProbes.keys()) {
      if (!next.has(id) || next.get(id)?.host.autoConnect === false) this.finishInitialProbe(id);
      else if (!this.syncTokens.has(id)) this.startInitialProbe(id);
    }
    return this.getSnapshot();
  }

  setLanguage(language: Language): AppSnapshot {
    this.language = language;
    this.emit();
    return this.getSnapshot();
  }

  async syncAll(options: { silent?: boolean } = {}): Promise<AppSnapshot> {
    await Promise.allSettled(
      [...this.hosts.values()]
        .filter((snapshot) => snapshot.host.autoConnect !== false)
        .map((snapshot) => this.syncHost(snapshot.host.id, options)),
    );
    return this.getSnapshot();
  }

  async syncHost(
    hostId: string,
    {
      silent = false,
      throwOnError = false,
    }: { silent?: boolean; throwOnError?: boolean } = {},
  ): Promise<HostSnapshot> {
    const current = this.hosts.get(hostId);
    if (!current) throw new Error(`Unknown host: ${hostId}`);
    // Background polls must never abort an in-flight manual connect or initial sync.
    if (silent) {
      const existing = this.inFlightSyncs.get(hostId);
      if (existing) return existing;
    }
    this.syncTokens.get(hostId)?.abort();
    const token = new AbortController();
    this.syncTokens.set(hostId, token);

    const run = (async (): Promise<HostSnapshot> => {
      if (!silent) {
        this.hosts.set(hostId, { ...current, runtimeState: "syncing", error: undefined });
        this.emit();
      }

      const timer = setTimeout(() => token.abort(new Error(
        `Host connection timed out after ${Math.ceil(this.hostSyncTimeoutMs / 1_000)} seconds`,
      )), this.hostSyncTimeoutMs);
      try {
        const remoteSessions = await waitWithSignal(this.sessionGateway.snapshot(current.host, token.signal), token.signal);
        // The probe can take seconds; the host may have been removed, edited,
        // or manually disconnected meanwhile. Apply the result to the latest
        // state only, so a stale probe never resurrects or reconnects a host.
        const latest = this.hosts.get(hostId);
        if (!latest || latest.runtimeState === "disconnected" || this.syncTokens.get(hostId) !== token) return latest ?? current;
        const sessions = this.decorateSessions(hostId, this.mergeSessions(hostId, remoteSessions));
        const next: HostSnapshot = {
          host: latest.host,
          runtimeState: "online",
          sessions,
          lastSyncedAt: new Date().toISOString(),
        };
        this.consecutiveFailures.delete(hostId);
        this.hosts.set(hostId, next);
        this.reconcileHostLinks(hostId);
        this.emit();
        return this.hosts.get(hostId) ?? next;
      } catch (error) {
        token.abort(error);
        const latest = this.hosts.get(hostId);
        if (this.syncTokens.get(hostId) !== token) return latest ?? current;
        if (!latest || latest.runtimeState === "disconnected") {
          if (throwOnError) throw error;
          return latest ?? current;
        }
        const message = error instanceof Error ? error.message : String(error);
        const failures = (this.consecutiveFailures.get(hostId) ?? 0) + 1;
        this.consecutiveFailures.set(hostId, failures);
        const keepLastKnownState =
          silent && current.runtimeState === "online" && failures < 3;
        const next: HostSnapshot = {
          ...latest,
          runtimeState: keepLastKnownState ? "online" : "offline",
          sessions: keepLastKnownState
            ? latest.sessions
            : latest.sessions.map((session) => ({ ...session, runtimeState: "unavailable" })),
          error: message,
        };
        this.hosts.set(hostId, next);
        this.reconcileHostLinks(hostId);
        this.emit();
        if (throwOnError) throw error;
        return this.hosts.get(hostId) ?? next;
      } finally {
        clearTimeout(timer);
        if (this.syncTokens.get(hostId) === token) {
          this.syncTokens.delete(hostId);
          this.finishInitialProbe(hostId);
        }
      }
    })();

    this.inFlightSyncs.set(hostId, run);
    try {
      return await run;
    } finally {
      if (this.inFlightSyncs.get(hostId) === run) this.inFlightSyncs.delete(hostId);
    }
  }

  disconnectHost(hostId: string): HostSnapshot {
    const current = this.hosts.get(hostId);
    if (!current) throw new Error(`Unknown host: ${hostId}`);
    this.syncTokens.get(hostId)?.abort();
    this.syncTokens.delete(hostId);
    const next: HostSnapshot = {
      ...current,
      runtimeState: "disconnected",
      sessions: current.sessions.map((session) => ({
        ...session,
        runtimeState: "unavailable",
      })),
      error: undefined,
    };
    this.consecutiveFailures.delete(hostId);
    this.hosts.set(hostId, next);
    this.reconcileHostLinks(hostId);
    this.finishInitialProbe(hostId);
    this.emit();
    return this.hosts.get(hostId) ?? next;
  }

  replaceHostSessions(hostId: string, sessions: SessionRecord[]): AppSnapshot {
    const current = this.hosts.get(hostId);
    if (!current) throw new Error(`Unknown host: ${hostId}`);
    this.syncTokens.get(hostId)?.abort();
    this.syncTokens.delete(hostId);
    this.hosts.set(hostId, {
      ...current,
      runtimeState: "online",
      sessions: this.mergeSessions(hostId, sessions),
      lastSyncedAt: new Date().toISOString(),
      error: undefined,
    });
    this.reconcileHostLinks(hostId);
    this.finishInitialProbe(hostId);
    this.emit();
    return this.getSnapshot();
  }

  private reconcileTaskLinks(): void {
    for (const id of this.hosts.keys()) this.reconcileHostLinks(id);
  }

  private reconcileHostLinks(hostId: string): void {
    const current = this.hosts.get(hostId)!;
    let sessions: SessionRecord[] | undefined;
    current.sessions.forEach((session, index) => {
      const taskId = this.taskBySession.get(session.id);
      if (session.taskId !== taskId) (sessions ??= current.sessions.slice())[index] = { ...session, taskId };
    });
    if (sessions) this.hosts.set(hostId, { ...current, sessions });
  }

  private mergeSessions(hostId: string, remoteSessions: SessionRecord[]): SessionRecord[] {
    return [
      ...remoteSessions.filter(
        (session) =>
          session.provider === "ccmux" && !this.hiddenSessionIds.has(session.id),
      ),
      ...this.manualSessions.filter((session) => session.hostId === hostId),
    ];
  }

  private withHostAvailability(
    host: HostRecord,
    sessions: SessionRecord[],
  ): SessionRecord[] {
    if (host.autoConnect !== false) return sessions;
    return sessions.map((session) => ({ ...session, runtimeState: "unavailable" }));
  }

  get domainRevisions(): Readonly<typeof this.revisions> {
    return { ...this.revisions };
  }

  private emit(): void {
    const snapshot = this.getSnapshot();
    const previous = this.published;
    this.published = snapshot;
    let changed = false;
    for (const key of ["tasks", "stages", "language"] as const) {
      if (previous?.[key] !== snapshot[key]) {
        this.revisions[key]++;
        changed = true;
      }
    }
    // Fresh probe timestamps remain visible to accounting, but don't advance
    // the business revision or wake the renderer and mobile subscriptions.
    if (!previous || (previous.hosts !== snapshot.hosts && (previous.hosts.length !== snapshot.hosts.length
      || snapshot.hosts.some((host, index) => !sameHost(previous.hosts[index], host))))) {
      this.revisions.hosts++;
      changed = true;
    }
    if (changed) this.revision++;
    const revision = this.revision;
    for (const listener of this.listeners) listener(snapshot);
    if (!changed) return;
    for (const listener of this.businessListeners) {
      // A listener can synchronously publish a newer business revision. A
      // nested timestamp-only refresh must not swallow the outer update.
      if (revision !== this.revision) break;
      listener(snapshot);
    }
  }
}

/** Each host has its own in-flight probe; an unreachable host cannot stall the next local tick. */
export function startHostPolling(coordinator: SnapshotCoordinator, intervalMs = 5_000): () => void {
  const inFlight = new Set<string>();
  const timer = setInterval(() => {
    for (const { host } of coordinator.getSnapshot().hosts) {
      if (host.autoConnect === false || inFlight.has(host.id)) continue;
      inFlight.add(host.id);
      void coordinator.syncHost(host.id, { silent: true }).catch(() => undefined)
        .finally(() => inFlight.delete(host.id));
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
