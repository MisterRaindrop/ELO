import { lstat, readdir } from "node:fs/promises";
import type { HostRecord } from "../../shared/contracts";
import { hostSessionKeeper } from "../../shared/session-keeper";
import { daemonEndpointPaths, endpointNamePrefix } from "../../daemon/daemon-paths";
import { processIsGone, readDaemonPidFile } from "../../daemon/endpoint/daemon-pid-file";

/**
 * Whether a Moshi daemon of this profile is running: one of the daemons whose files are in
 * `runtimeDir` (any build of the current protocol) has its socket in place and the process its pid
 * file names is alive. Only looks at files and the process table: it never connects (a connection
 * would hold back a fresh daemon's retirement) and never starts a daemon, unlike the daemon manager.
 */
export async function daemonRunning(runtimeDir: string): Promise<boolean> {
  let names: string[];
  try {
    names = await readdir(runtimeDir);
  } catch {
    return false;
  }
  const prefix = endpointNamePrefix();
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(".pid")) continue;
    const paths = daemonEndpointPaths(runtimeDir, name.slice(prefix.length, -".pid".length));
    const record = readDaemonPidFile(paths.pidPath);
    if (!record || processIsGone(record.pid)) continue;
    if (await lstat(paths.socketPath).then(() => true, () => false)) return true;
  }
  return false;
}

/**
 * The last known answer of `daemonRunning`, for synchronous callers (which hosts the daemon backend
 * serves). Asking it starts a fresh look in the background once the answer is older than `maxAgeMs`.
 */
export class DaemonPresence {
  private running = false;
  private checkedAt = Number.NEGATIVE_INFINITY;
  private pending: Promise<boolean> | undefined;

  constructor(
    private readonly check: () => Promise<boolean>,
    private readonly options: { maxAgeMs?: number; now?: () => number } = {},
  ) {}

  /** Whether a daemon was running when last looked; looks again in the background when stale. */
  known(): boolean {
    const now = this.options.now?.() ?? Date.now();
    if (now - this.checkedAt >= (this.options.maxAgeMs ?? 5_000)) void this.refresh();
    return this.running;
  }

  /** Looks now (once at a time) and returns the answer. */
  refresh(): Promise<boolean> {
    this.pending ??= this.check().catch(() => false).then((running) => {
      this.running = running;
      this.checkedAt = this.options.now?.() ?? Date.now();
      this.pending = undefined;
      return running;
    });
    return this.pending;
  }
}

/**
 * Whether to ask the daemon about this Mac (DaemonBackend's `wanted`): when it keeps its sessions
 * there, when daemon sessions are still in the list, or when a daemon of this profile is running
 * anyway. A Mac switched back to tmux thus still lists (and can open or end) the daemon terminals
 * that kept running; one that never used the daemon leaves it unstarted.
 */
export function daemonWanted(
  host: HostRecord,
  facts: { localUser: string | undefined; hasDaemonSessions: boolean; daemonRunning: boolean },
): boolean {
  return hostSessionKeeper(host, facts.localUser) === "daemon" || facts.hasDaemonSessions || facts.daemonRunning;
}
