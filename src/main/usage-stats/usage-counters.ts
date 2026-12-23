import { randomUUID } from "node:crypto";
import { promises as fs, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AppSnapshot } from "../../shared/contracts";
import type { UsageProvider } from "../../shared/usage-stats";

const COUNTERS_VERSION = 1;
/** A host sync later than this after the previous one adds at most this much working time per pane. */
export const MAX_WORKING_GAP_MS = 30_000;
const SAVE_DELAY_MS = 15_000;

export interface UsageCountersState {
  /** When this version first ran: the counters cover the time since. */
  trackedSince: number;
  sessionsStarted: number;
  workingMs: number;
  providers: Record<UsageProvider, boolean>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

/**
 * Moshi's own counters for 统计和使用情况, kept in usage-counters.json in Moshi's data directory:
 * sessions started from the new-session page, the time Agents' panes spent in the hook state
 * "working", which providers are scanned, and since when this is kept. Unlike the usage cache it
 * cannot be rebuilt, so it is a file of its own.
 */
export class UsageCounters {
  readonly filePath: string;
  private state: UsageCountersState | undefined;
  private readonly now: () => number;
  private saveTimer: NodeJS.Timeout | undefined;
  private writing: Promise<void> = Promise.resolve();
  private loading: Promise<UsageCountersState> | undefined;
  /** The file has been read: until then nothing is written over it. */
  private ready = false;
  /** Per host: the last sync seen and the panes then working. */
  private readonly hosts = new Map<string, { syncedAt: number; working: Set<string> }>();

  constructor(options: { dataDirectory: string; fileName?: string; now?: () => number }) {
    this.filePath = path.join(options.dataDirectory, options.fileName ?? "usage-counters.json");
    this.now = options.now ?? Date.now;
  }

  /** Reads the file once; counts made before it was read are added to what it holds. */
  load(): Promise<UsageCountersState> {
    this.loading ??= this.read();
    return this.loading;
  }

  private async read(): Promise<UsageCountersState> {
    let parsed: unknown;
    let missing = false;
    try {
      parsed = JSON.parse(await fs.readFile(this.filePath, "utf8"));
    } catch (error) {
      missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    const value = isRecord(parsed) && parsed.version === COUNTERS_VERSION ? parsed : undefined;
    if (!value && !missing) await fs.rename(this.filePath, `${this.filePath}.damaged`).catch(() => undefined);
    const providers = isRecord(value?.providers) ? value.providers : {};
    const early = this.state;
    this.state = {
      trackedSince: typeof value?.trackedSince === "number" && value.trackedSince > 0 ? value.trackedSince : (early?.trackedSince ?? this.now()),
      sessionsStarted: count(value?.sessionsStarted) + (early?.sessionsStarted ?? 0),
      workingMs: count(value?.workingMs) + (early?.workingMs ?? 0),
      providers: {
        claude: providers.claude !== false,
        codex: providers.codex !== false,
        google: providers.google !== false,
      },
    };
    this.ready = true;
    if (!value || early) await this.flush();
    return this.state;
  }

  current(): UsageCountersState {
    return this.state ?? { trackedSince: this.now(), sessionsStarted: 0, workingMs: 0, providers: { claude: true, codex: true, google: true } };
  }

  /** A session started from the new-session page. */
  sessionStarted(): void {
    const state = this.mutable();
    state.sessionsStarted++;
    this.scheduleSave();
  }

  async setProvider(provider: UsageProvider, enabled: boolean): Promise<void> {
    const state = await this.load();
    state.providers = { ...state.providers, [provider]: enabled };
    await this.flush();
  }

  /**
   * Adds the working time the hosts' latest syncs show. Each host sync reads every pane's hook
   * state; a pane working at one sync adds the time to the host's next sync (at most
   * MAX_WORKING_GAP_MS, so a host unreachable for a while adds nothing it did not see). A snapshot
   * without a new sync of the host adds nothing.
   */
  observe(snapshot: AppSnapshot): void {
    let added = 0;
    const present = new Set<string>();
    for (const entry of snapshot.hosts) {
      present.add(entry.host.id);
      const syncedAt = entry.lastSyncedAt ? Date.parse(entry.lastSyncedAt) : Number.NaN;
      if (!Number.isFinite(syncedAt)) continue;
      const previous = this.hosts.get(entry.host.id);
      if (previous && syncedAt <= previous.syncedAt) continue;
      if (previous) added += Math.min(syncedAt - previous.syncedAt, MAX_WORKING_GAP_MS) * previous.working.size;
      const working = new Set<string>();
      if (entry.runtimeState === "online") {
        for (const session of entry.sessions) {
          if (session.hookState?.state === "working") working.add(session.hookState.paneId);
        }
      }
      this.hosts.set(entry.host.id, { syncedAt, working });
    }
    for (const hostId of [...this.hosts.keys()]) if (!present.has(hostId)) this.hosts.delete(hostId);
    if (added > 0) {
      this.mutable().workingMs += added;
      this.scheduleSave();
    }
  }

  private mutable(): UsageCountersState {
    this.state ??= { trackedSince: this.now(), sessionsStarted: 0, workingMs: 0, providers: { claude: true, codex: true, google: true } };
    return this.state;
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.flush().catch((error) => console.error("统计计数保存失败", error));
    }, SAVE_DELAY_MS);
    this.saveTimer.unref?.();
  }

  /** On quit: the working time since the last save is written before the process ends. */
  flushSync(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    if (!this.state || !this.ready) return;
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      writeFileSync(temporaryPath, JSON.stringify({ version: COUNTERS_VERSION, ...this.state }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      renameSync(temporaryPath, this.filePath);
    } catch (error) {
      try { unlinkSync(temporaryPath); } catch { /* not written */ }
      console.error("统计计数保存失败", error);
    }
  }

  /** Writes the counters now. */
  flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    const state = this.state;
    if (!state || !this.ready) return this.writing;
    const text = JSON.stringify({ version: COUNTERS_VERSION, ...state }, null, 2) + "\n";
    const write = async (): Promise<void> => {
      const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
      await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      try {
        await fs.writeFile(temporaryPath, text, { encoding: "utf8", mode: 0o600 });
        await fs.rename(temporaryPath, this.filePath);
      } catch (error) {
        await fs.unlink(temporaryPath).catch(() => undefined);
        throw error;
      }
    };
    this.writing = this.writing.then(write, write);
    return this.writing;
  }
}
