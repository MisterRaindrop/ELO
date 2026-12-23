// What daemons of other builds leave in the runtime directory once they are gone. A daemon never
// removes its own socket name on exit (the endpoint protocol), and every development rebuild is a
// new version, so each one left a socket and a log behind for good. Here, during discovery, the
// leftovers of a version are removed only when that daemon is proven dead: no live process in its
// pid file, and its socket refuses or is missing. A probe that proves nothing leaves it alone.
import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { daemonEndpointPaths, endpointNamePrefix } from "../../daemon/daemon-paths";
import { endpointIsProvenDead, probeSocketConnect, type SocketProbeOutcome } from "../../daemon/endpoint/daemon-endpoint-probe";
import { processIsGone, readDaemonPidFile } from "../../daemon/endpoint/daemon-pid-file";
import { isDaemonNamedPipe } from "../../daemon/endpoint/daemon-socket-endpoint-path";
import { removeDeadMacosDaemonHosts } from "./macos-daemon-host";

/** A dead daemon's log is kept this long after its last write, to look into why it went. */
export const deadDaemonLogKeepMs = 24 * 60 * 60 * 1_000;

const suffixes = [".sock", ".log", ".pid", ".token"] as const;

export interface DaemonLeftoverOptions {
  runtimeDir: string;
  ownVersion: string;
  now?: () => number;
  probe?: (socketPath: string) => Promise<SocketProbeOutcome>;
  daemonHostRootDir?: string;
  ownHostDir?: string;
  listLiveProcessArgs?: () => string[] | null;
}

export type LeftoverCleanupOptions = DaemonLeftoverOptions;

function liveProcess(pidPath: string): boolean {
  const pidFile = readDaemonPidFile(pidPath);
  return pidFile !== null && !processIsGone(pidFile.pid);
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Removes what dead daemons of other versions left. Returns the files removed. */
export async function removeDeadDaemonLeftovers(options: DaemonLeftoverOptions): Promise<string[]> {
  const prefix = endpointNamePrefix();
  let names: string[];
  try {
    names = readdirSync(options.runtimeDir);
  } catch {
    names = [];
  }
  const versions = new Set<string>();
  for (const file of names) {
    if (!file.startsWith(prefix)) continue;
    const suffix = suffixes.find((candidate) => file.endsWith(candidate));
    if (suffix) versions.add(file.slice(prefix.length, -suffix.length));
  }
  const own = daemonEndpointPaths(options.runtimeDir, options.ownVersion).name;
  const probe = options.probe ?? probeSocketConnect;
  const now = options.now ?? Date.now;
  const removed: string[] = [];
  for (const version of versions) {
    const paths = daemonEndpointPaths(options.runtimeDir, version);
    if (paths.name === own) continue;
    // A token or a live pid means the daemon is there (or starting): not ours to touch.
    if (exists(paths.tokenPath) || liveProcess(paths.pidPath)) continue;
    const namedPipe = isDaemonNamedPipe(paths.socketPath);
    if (namedPipe) {
      if (!endpointIsProvenDead(await probe(paths.socketPath))) continue;
      if (exists(paths.tokenPath) || liveProcess(paths.pidPath)) continue;
    } else if (exists(paths.socketPath)) {
      if (!endpointIsProvenDead(await probe(paths.socketPath))) continue;
      // Looked again after the probe: a daemon of that version may have started meanwhile.
      if (exists(paths.tokenPath) || liveProcess(paths.pidPath)) continue;
      try {
        unlinkSync(paths.socketPath);
        removed.push(paths.socketPath);
      } catch {
        // Someone else removed or replaced it.
      }
    }
    if (!namedPipe && exists(paths.socketPath)) continue;
    try {
      if (now() - lstatSync(paths.logPath).mtimeMs >= deadDaemonLogKeepMs) {
        unlinkSync(paths.logPath);
        removed.push(paths.logPath);
      }
    } catch {
      // No log.
    }
    try {
      if (exists(paths.pidPath) && !liveProcess(paths.pidPath)) {
        unlinkSync(paths.pidPath);
        removed.push(paths.pidPath);
      }
    } catch {
      // Gone already.
    }
  }
  if (options.daemonHostRootDir) {
    try {
      await removeDeadMacosDaemonHosts({
        hostRootDir: options.daemonHostRootDir,
        runtimeDir: options.runtimeDir,
        ownHostDir: options.ownHostDir,
        now: options.now,
        listLiveProcessArgs: options.listLiveProcessArgs,
      });
    } catch {
      // Host cleanup errors must never break socket cleanup.
    }
  }
  return removed;
}
