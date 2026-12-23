import type { HostRecord, HostSnapshot } from "../../shared/contracts";
import type { HostHookStatus } from "../../shared/hook-contracts";
import type { HookInstaller } from "./HookInstaller";

export interface HookAutoUpdaterOptions {
  installer: Pick<HookInstaller, "update">;
  /** Something on the host changed; `status` is what it reports now. */
  onUpdated(host: HostRecord, status: HostHookStatus): void;
  /** A check or an update that failed; the host keeps its old hooks and the settings page still offers the update. */
  onError?(host: HostRecord, error: unknown): void;
  /** A host that connects again within this long is not checked again (a flapping link, a Mac waking). */
  recheckAfterMs?: number;
  now?: () => number;
}

const RECHECK_AFTER_MS = 10 * 60_000;
const PARALLEL = 2;

/**
 * Brings the Moshi hooks on each host up to date when the host connects, so the settings page does
 * not have to ask for it. Only hooks the user installed earlier are touched (HookInstaller.update);
 * hosts are checked two at a time, once per connection.
 */
export class HookAutoUpdater {
  private connected = new Set<string>();
  private readonly queue: HostRecord[] = [];
  private readonly queued = new Set<string>();
  private readonly checkedAt = new Map<string, number>();
  private running = 0;
  private stopped = false;
  private readonly recheckAfterMs: number;
  private readonly now: () => number;

  constructor(private readonly options: HookAutoUpdaterOptions) {
    this.recheckAfterMs = options.recheckAfterMs ?? RECHECK_AFTER_MS;
    this.now = options.now ?? Date.now;
  }

  /** Feed every snapshot; hosts that have just connected are queued for a check. */
  observe(snapshot: { hosts: readonly HostSnapshot[] }): void {
    if (this.stopped) return;
    const connected = new Set<string>();
    for (const entry of snapshot.hosts) {
      // "syncing" is a connected host refreshing its sessions, not a new connection.
      if (entry.runtimeState !== "online" && entry.runtimeState !== "syncing") continue;
      connected.add(entry.host.id);
      if (!this.connected.has(entry.host.id)) this.enqueue(entry.host);
    }
    this.connected = connected;
  }

  stop(): void {
    this.stopped = true;
    this.queue.length = 0;
    this.queued.clear();
  }

  private enqueue(host: HostRecord): void {
    const last = this.checkedAt.get(host.id);
    if (this.queued.has(host.id) || (last !== undefined && this.now() - last < this.recheckAfterMs)) return;
    this.queued.add(host.id);
    this.queue.push(host);
    this.pump();
  }

  private pump(): void {
    while (!this.stopped && this.running < PARALLEL && this.queue.length) {
      const host = this.queue.shift()!;
      this.queued.delete(host.id);
      this.checkedAt.set(host.id, this.now());
      this.running += 1;
      void this.options.installer.update(host).then(
        ({ updated, ...status }) => {
          if (updated && !this.stopped) this.options.onUpdated(host, status);
        },
        (error: unknown) => {
          // Try again on the next connection rather than waiting out the recheck window.
          this.checkedAt.delete(host.id);
          if (!this.stopped) this.options.onError?.(host, error);
        },
      ).finally(() => {
        this.running -= 1;
        this.pump();
      });
    }
  }
}
