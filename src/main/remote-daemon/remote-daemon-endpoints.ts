// How DaemonManager reaches the Moshi daemon on a remote host. The daemon listens on a unix socket
// on the host; this makes it a unix socket on this Mac:
//
//   master  `ssh -O forward -L local.sock:remote.sock` on Moshi's shared ControlMaster. DaemonClient's
//           two connections (control and stream) are two forwarded channels of the one ssh
//           connection, which they also keep open (ControlPersist counts open channels).
//   bridge  for hosts whose sshd refuses unix-socket forwarding (AllowStreamLocalForwarding no):
//           a local socket server; each connection runs that daemon's Node or Rust bridge over
//           an SSH exec channel.
//
// "auto" tries master first and falls back to bridge when a daemon hello does not get through.
// The daemon's token is read on the host and kept in a private file here (DaemonClient reads a
// file); it changes with every daemon start, so it is read again with every connection made.
import { createHash } from "node:crypto";
import { rmSync, writeFileSync, renameSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { ResourceHandle } from "../../shared/uplink/contracts";
import type { RemoteStreamOptions, SshRouteOwner } from "../providers/ccmux/ssh-runner";
import type { HostRecord } from "../../shared/contracts";
import type { DaemonReadyMessage } from "../../daemon/daemon-main";
import type { DaemonEndpoint, DaemonEndpointId, DaemonEndpointSource } from "../daemon/daemon-manager";
import { DaemonClient, DaemonConnectionError } from "../daemon/daemon-client";
import { ensureOwnedPrivateDir } from "../../daemon/endpoint/daemon-socket-endpoint-path";
import type { RemoteDaemonEndpoint, RemoteDaemonInstaller, RemoteDaemonInstallation, RemoteDaemonStart, RemoteHostProbe } from "./remote-daemon-installer";

export type BridgeSpec =
  | { readonly kind: "node"; readonly nodePath: string }
  | { readonly kind: "rust"; readonly executable: string };

export type RemoteDaemonShimMeta = {
  execPath?: string;
  entryPath?: string;
};

function shimMetaFromBridge(
  bridge: BridgeSpec | null,
  runtimeDir: string,
  daemonVersion: string,
  versionDir?: string,
): RemoteDaemonShimMeta | undefined {
  if (!bridge) return undefined;
  if (bridge.kind === "rust") return { execPath: bridge.executable };
  const dir = versionDir
    ?? (runtimeDir.includes("/run/") ? `${runtimeDir.slice(0, runtimeDir.lastIndexOf("/run/"))}/versions/${daemonVersion}` : undefined);
  return { execPath: bridge.nodePath, ...(dir ? { entryPath: `${dir}/daemon-entry.js` } : {}) };
}

export type RemoteForwarding = "auto" | "master" | "bridge";

/** What the endpoints need of the ssh runner (KeychainSshRunner). */
export interface RemoteSocketTransport {
  forwardUnixSocket(host: HostRecord, localPath: string, remotePath: string): Promise<void>;
  acquireUnixForward?(host: HostRecord, localPath: string, remotePath: string, options: Pick<RemoteStreamOptions, "onRoute">): Promise<Readonly<ResourceHandle> | undefined>;
  cancelUnixForward(host: HostRecord, localPath: string, remotePath: string, handle?: ResourceHandle): Promise<void>;
  routeOwner?(host: HostRecord): Promise<SshRouteOwner>;
  spawnStream(host: HostRecord, argv: readonly string[], options?: RemoteStreamOptions): Promise<ChildProcessWithoutNullStreams>;
}

export interface RemoteDaemonEndpointsOptions {
  /** The host's current record. */
  host: () => HostRecord;
  installer: Pick<RemoteDaemonInstaller, "ensure" | "endpoints" | "readToken" | "cleanup"> & Partial<Pick<RemoteDaemonInstaller, "prepare" | "probeReadOnly" | "isDead" | "isCurrentBuild" | "engine">>;
  transport: RemoteSocketTransport;
  /** Moshi's profile (its userData directory name): one daemon runtime directory per profile. */
  profile: string;
  /** A private (0700) directory on this Mac with a short path: local sockets and token copies. */
  localDir: string;
  forwarding?: RemoteForwarding;
  /** Legacy packages prepare the configured build before adopting a running daemon. */
  prepareBeforeDiscovery?: boolean;
  /** After each ensure (install and start) or prepare (install only): the probe, for status and warnings. */
  onEnsured?: (result: { probe: RemoteHostProbe; installation: RemoteDaemonInstallation; start?: RemoteDaemonStart }) => void;
  /** How often leftovers of dead daemons are looked for on the host (default 10 minutes). */
  cleanupEveryMs?: number;
  /** How long a hello through a fresh forward may take before "auto" tries the bridge. */
  verifyTimeoutMs?: number;
  bridgeHandshakeTimeoutMs?: number;
}

/** Printed by the bridge once connected, so login-shell output before it is skipped. */
export const BRIDGE_READY_LINE = "MOSHI_BRIDGE_READY";

/** Runs under the uploaded Node on the host: argv[1] is the daemon socket. */
export const BRIDGE_SCRIPT = [
  "const s=require('net').createConnection({path:process.argv[1],allowHalfOpen:true});",
  "s.on('connect',()=>{process.stdout.write('MOSHI_BRIDGE_READY\\n');process.stdin.pipe(s);s.pipe(process.stdout,{end:false})});",
  "s.on('end',()=>process.stdout.end());",
  "s.on('error',e=>{process.stderr.write(String(e)+'\\n');process.exitCode=1;process.stdout.end()});",
  "s.on('close',()=>process.stdin.pause());",
].join("");

type Forward = {
  remote: string;
  local: string;
  kind: "master" | "bridge";
  owner?: SshRouteOwner;
  close: () => Promise<void>;
};

const uplinkHandshakeMs = 30_000;

type Endpoint = { paths: DaemonEndpoint & { engine: BridgeSpec["kind"] }; forward: Forward; nonce: string };

/**
 * Teardowns of forwards still running, by local socket path, across instances: a host closed and
 * at once opened again reuses its paths, and the old forward's cancel must not remove the new
 * socket. A new forward on a path waits for these first.
 */
const closingPaths = new Map<string, Promise<void>>();

function closeForward(forward: Forward): Promise<void> {
  const previous = closingPaths.get(forward.local) ?? Promise.resolve();
  const closing = previous.then(() => forward.close()).catch(() => undefined);
  closingPaths.set(forward.local, closing);
  void closing.then(() => {
    if (closingPaths.get(forward.local) === closing) closingPaths.delete(forward.local);
  });
  return closing;
}

/** Thrown when close() came while a deploy or discovery was in flight. */
export class RemoteEndpointsClosedError extends Error {
  constructor() {
    super("已断开");
    this.name = "RemoteEndpointsClosedError";
  }
}

export class RemoteDaemonEndpoints implements DaemonEndpointSource {
  private readonly forwards = new Map<string, Endpoint>();
  private readonly metaByLocalSocket = new Map<string, RemoteDaemonShimMeta>();
  private hostForcedEngine: BridgeSpec["kind"] | undefined;
  private mode: "master" | "bridge" | null;
  private readonly opening = new Map<string, Promise<Endpoint>>();
  // WP-06 routes creates to the selected engine. Keep a busy opposite endpoint accepting so
  // a rollback can reuse its immutable installId while its PTYs are still running.
  readonly preserveBusyAcrossEngines = true;
  private cleanedAt = Number.NEGATIVE_INFINITY;
  /** Bumped by close(): work started before it creates nothing after it. */
  private epoch = 0;

  constructor(private readonly options: RemoteDaemonEndpointsOptions) {
    this.mode = options.forwarding === "bridge" ? "bridge" : options.forwarding === "master" ? "master" : null;
  }

  /** The most recently selected forwarding for this host. */
  get forwarding(): "master" | "bridge" | null {
    return this.mode;
  }

  /** Remote shim executable metadata learned when ensuring or discovering a forwarded endpoint. */
  shimMeta(localSocketPath: string): RemoteDaemonShimMeta | undefined {
    return this.metaByLocalSocket.get(localSocketPath);
  }

  own(): Promise<DaemonEndpoint> {
    return this.launchEngine(this.options.installer.engine ?? "node");
  }

  forcedEngine(): BridgeSpec["kind"] | undefined {
    return this.hostForcedEngine;
  }

  async launchEngine(engine: BridgeSpec["kind"]): Promise<DaemonEndpoint & { engine: BridgeSpec["kind"] }> {
    const epoch = this.epoch;
    const host = this.options.host();
    const ensured = await this.options.installer.ensure(host, this.options.profile, this.hostForcedEngine ?? engine);
    this.assertOpen(epoch);
    if (ensured.probe.os === "Darwin") this.hostForcedEngine = ensured.installation.engine;
    this.options.onEnsured?.(ensured);
    const { installation, start } = ensured;
    return (await this.connectable(epoch, host, installation.endpointName, start.ready, start.runtimeDir,
      installation.bridge, installation.engine, installation.appVersion, installation.versionDir)).paths;
  }

  async candidates(): Promise<DaemonEndpoint[]> {
    const epoch = this.epoch;
    const host = this.options.host();
    if (this.options.prepareBeforeDiscovery && this.options.installer.prepare) {
      const prepared = await this.options.installer.prepare(host, this.options.profile);
      this.assertOpen(epoch);
      if (prepared.probe.os === "Darwin") this.hostForcedEngine = prepared.installation.engine;
      this.options.onEnsured?.(prepared);
    }
    const candidates = await this.discover(epoch, host, new Set());
    // An existing Rust daemon can be adopted without ever calling ensure(). Linux supports
    // both engines, so only a host probe can distinguish it from a Rust-only Mac.
    const { installer } = this.options;
    if (!this.hostForcedEngine && installer.probeReadOnly && candidates.some(({ engine }) => engine === "rust")) {
      const probe = await installer.probeReadOnly(host);
      this.assertOpen(epoch);
      if (probe.os === "Darwin") this.hostForcedEngine = "rust";
    }
    return candidates;
  }

  others(connected: ReadonlySet<string>): Promise<DaemonEndpoint[]> {
    return this.discover(this.epoch, this.options.host(), connected);
  }

  isDead(id: DaemonEndpointId): Promise<boolean> {
    return this.options.installer.isDead?.(this.options.host(), this.options.profile, id) ?? Promise.resolve(false);
  }

  isCurrentBuild(id: Pick<DaemonEndpointId, "engine" | "buildId">): boolean {
    return this.options.installer.isCurrentBuild?.(id) ?? false;
  }

  private async discover(epoch: number, host: HostRecord, connected: ReadonlySet<string>): Promise<DaemonEndpoint[]> {
    const endpoints = await this.options.installer.endpoints(host, this.options.profile);
    this.assertOpen(epoch);
    return Promise.all(endpoints.map(async (endpoint) => {
      const { endpointName, ready, bridge, runtimeDir } = endpoint;
      const known = ready && this.forwards.get(ready.socketPath);
      if (known && known.nonce === ready?.launchNonce && connected.has(endpointName) && !known.forward.owner?.signal?.aborted) {
        known.paths.appVersion = endpoint.appVersion ?? known.paths.appVersion;
        return known.paths;
      }
      if (ready) {
        try {
          return (await this.connectable(epoch, host, endpointName, ready, runtimeDir, bridge, endpoint.engine, endpoint.appVersion, endpoint.versionDir)).paths;
        } catch (error) {
          if (error instanceof RemoteEndpointsClosedError) throw error;
        }
      }
      // Retain census evidence when authentication, forwarding or startup is inconclusive.
      return this.unreachable(endpoint);
    }));
  }

  private unreachable(endpoint: RemoteDaemonEndpoint): DaemonEndpoint {
    return { name: endpoint.endpointName, engine: endpoint.engine, daemonVersion: endpoint.installId, appVersion: endpoint.appVersion,
      runtimeDir: endpoint.runtimeDir, socketPath: "", tokenPath: "", pidPath: "", logPath: "", historyDir: "" };
  }

  private assertOpen(epoch: number): void {
    if (epoch !== this.epoch) throw new RemoteEndpointsClosedError();
  }

  /** Discovery asks every few seconds; the host is cleaned at most every cleanupEveryMs. */
  async cleanup(): Promise<void> {
    const now = Date.now();
    if (now - this.cleanedAt < (this.options.cleanupEveryMs ?? 10 * 60_000)) return;
    this.cleanedAt = now;
    await this.options.installer.cleanup(this.options.host(), this.options.profile);
  }

  /** Path names are reused. A late disconnect may release only its exact forward. */
  invalidate(paths: DaemonEndpoint, stalled: boolean): void {
    for (const [remote, endpoint] of this.forwards) {
      if (endpoint.paths !== paths) continue;
      console.info("[remote-daemon] Forward invalidated", {
        route: paths.transport?.route ?? "direct", kind: endpoint.forward.kind,
        reason: stalled ? "transport-stalled" : paths.transport?.signal?.aborted ? "route-changed" : "daemon-disconnected",
      });
      this.forwards.delete(remote);
      this.metaByLocalSocket.delete(paths.socketPath);
      void closeForward(endpoint.forward);
      rmSync(paths.tokenPath, { force: true });
      if (stalled) endpoint.forward.owner?.reportStall();
      return;
    }
  }

  /** Forwards and token copies go; work in flight finds itself closed (RemoteEndpointsClosedError). */
  close(): void {
    this.epoch += 1;
    const forwards = [...this.forwards.values()];
    this.forwards.clear();
    this.metaByLocalSocket.clear();
    for (const { forward, paths } of forwards) {
      void closeForward(forward);
      rmSync(paths.tokenPath, { force: true });
    }
  }

  /** A fresh token copy and forward for one daemon; the old forward of that socket goes first. */
  private async connectable(epoch: number, host: HostRecord, endpointName: string, ready: DaemonReadyMessage,
    runtimeDir: string, bridge: BridgeSpec | null, engine: BridgeSpec["kind"], appVersion?: string, versionDir?: string): Promise<Endpoint> {
    const underway = this.opening.get(ready.socketPath);
    if (underway) {
      const endpoint = await underway;
      this.assertOpen(epoch);
      if (endpoint.nonce === ready.launchNonce && this.forwards.get(ready.socketPath) === endpoint && !endpoint.forward.owner?.signal?.aborted) {
        endpoint.paths.appVersion = appVersion ?? endpoint.paths.appVersion;
        const meta = shimMetaFromBridge(bridge, runtimeDir, ready.daemonVersion, versionDir);
        if (meta) this.metaByLocalSocket.set(endpoint.paths.socketPath, meta);
        return endpoint;
      }
    }
    const opening = this.openForward(epoch, host, endpointName, ready, runtimeDir, bridge, engine, appVersion, versionDir);
    this.opening.set(ready.socketPath, opening);
    try {
      return await opening;
    } finally {
      if (this.opening.get(ready.socketPath) === opening) this.opening.delete(ready.socketPath);
    }
  }

  private async openForward(epoch: number, host: HostRecord, endpointName: string, ready: DaemonReadyMessage,
    runtimeDir: string, bridge: BridgeSpec | null, engine: BridgeSpec["kind"], appVersion?: string, versionDir?: string): Promise<Endpoint> {
    const token = await this.options.installer.readToken(host, this.options.profile, endpointName, ready);
    this.assertOpen(epoch);
    // The directory holds the token and the socket a hello is sent to: it must be ours alone.
    ensureOwnedPrivateDir(this.options.localDir, process.getuid?.() ?? -1);
    const key = createHash("sha256").update(`${host.id}\0${ready.daemonVersion}\0${ready.socketPath}`).digest("hex").slice(0, 16);
    const tokenPath = join(this.options.localDir, `rd-${key}.token`);
    const local = join(this.options.localDir, `rd-${key}.sock`);
    const previous = this.forwards.get(ready.socketPath);
    if (previous) {
      this.forwards.delete(ready.socketPath);
      void closeForward(previous.forward);
    }
    // An earlier forward on this path (this host, closed and opened again) is gone first.
    await closingPaths.get(local);
    this.assertOpen(epoch);
    const temporary = `${tokenPath}.${process.pid}.tmp`;
    writeFileSync(temporary, `${token}\n`, { mode: 0o600 });
    renameSync(temporary, tokenPath);
    const paths: Endpoint["paths"] = {
      name: endpointName,
      daemonVersion: ready.daemonVersion,
      appVersion,
      runtimeDir,
      engine,
      socketPath: local,
      tokenPath,
      // On the host; nothing here reads them.
      pidPath: "",
      logPath: "",
      historyDir: "",
    };
    let forward: Forward;
    try {
      if (this.options.forwarding === "master") {
        forward = await this.master(host, local, ready.socketPath);
      } else if (this.mode === "bridge" && bridge) {
        forward = await this.bridge(host, local, ready.socketPath, bridge);
      } else if (this.options.forwarding === "bridge") {
        throw new Error(`No bridge executable is available for ${endpointName}`);
      } else {
        const tried = await this.master(host, local, ready.socketPath).catch(() => null);
        if (tried && (await this.reachable(paths, tried.owner))) {
          this.mode = "master";
          forward = tried;
        } else {
          if (tried) await closeForward(tried);
          if (!bridge) throw new Error(`No bridge executable is available for ${endpointName}`);
          this.assertOpen(epoch);
          forward = await this.bridge(host, local, ready.socketPath, bridge);
          this.mode = "bridge";
        }
      }
    } catch (error) {
      rmSync(tokenPath, { force: true });
      throw error;
    }
    if (epoch !== this.epoch || forward.owner?.signal?.aborted) {
      // Closed while forwarding: undo it.
      void closeForward(forward);
      rmSync(tokenPath, { force: true });
      throw new RemoteEndpointsClosedError();
    }
    paths.transport = forward.owner;
    if (forward.owner?.route === "uplink") paths.connectTimeoutMs = uplinkHandshakeMs;
    const endpoint = { paths, forward, nonce: ready.launchNonce };
    const signal = forward.owner?.signal;
    if (signal) {
      const invalidate = () => this.invalidate(paths, false);
      signal.addEventListener("abort", invalidate, { once: true });
      const close = forward.close;
      forward.close = () => {
        signal.removeEventListener("abort", invalidate);
        return close();
      };
    }
    this.forwards.set(ready.socketPath, endpoint);
    const meta = shimMetaFromBridge(bridge, runtimeDir, ready.daemonVersion, versionDir);
    if (meta) this.metaByLocalSocket.set(local, meta);
    return endpoint;
  }

  /**
   * Whether a daemon hello gets through the socket. The checking client stays connected a while
   * (until the manager has its own connection): a daemon without terminals exits when its last
   * client leaves.
   */
  private async reachable(paths: DaemonEndpoint, owner?: SshRouteOwner): Promise<boolean> {
    const client = new DaemonClient({
      socketPath: paths.socketPath, tokenPath: paths.tokenPath, transport: owner,
      connectTimeoutMs: this.options.verifyTimeoutMs ?? (owner?.route === "uplink" ? uplinkHandshakeMs : 5_000),
    });
    try {
      await client.connect();
      setTimeout(() => client.disconnect(), 15_000).unref();
      return true;
    } catch (error) {
      client.disconnect();
      if (error instanceof DaemonConnectionError && error.stalled) owner?.reportStall();
      return false;
    }
  }

  private async master(host: HostRecord, local: string, remote: string): Promise<Forward> {
    const { transport } = this.options;
    let owner: SshRouteOwner | undefined;
    let handle: ResourceHandle | undefined;
    if (transport.acquireUnixForward) {
      handle = await transport.acquireUnixForward(host, local, remote, { onRoute: (route) => { owner = route; } });
    } else await transport.forwardUnixSocket(host, local, remote);
    return { remote, local, owner, kind: "master", close: () => transport.cancelUnixForward(host, local, remote, handle) };
  }

  private async bridge(host: HostRecord, local: string, remote: string, spec: BridgeSpec): Promise<Forward> {
    const argv = spec.kind === "node" ? [spec.nodePath, "-e", BRIDGE_SCRIPT, remote]
      : [spec.executable, "bridge", remote];
    rmSync(local, { force: true });
    const sockets = new Set<Socket>();
    const owner = await this.options.transport.routeOwner?.(host);
    const timeoutMs = this.options.bridgeHandshakeTimeoutMs ?? (owner?.route === "uplink" ? uplinkHandshakeMs : 10_000);
    const onEnd = (error?: Error, stderrTail?: string) => {
      if (error instanceof BridgeTimeoutError) owner?.reportStall();
      if (error || stderrTail) console.warn("[remote-daemon] SSH bridge ended", {
        hostId: host.id, engine: spec.kind, error: error?.message, stderrTail,
      });
    };
    const server: Server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (socket) => {
      sockets.add(socket);
      const deadline = Date.now() + timeoutMs;
      const opening = setTimeout(() => { socket.destroy(); owner?.reportStall(); }, timeoutMs);
      opening.unref();
      socket.on("error", () => undefined);
      socket.once("close", () => { clearTimeout(opening); sockets.delete(socket); });
      void this.options.transport.spawnStream(host, argv, {
        signal: owner?.signal,
        onRoute: (route) => {
          if (owner && (route.signal !== owner.signal || route.route !== owner.route || route.generation !== owner.generation)) {
            throw new Error("Daemon bridge route changed");
          }
        },
      }).then(
        (child) => {
          clearTimeout(opening);
          if (socket.destroyed) {
            child.on("error", () => undefined);
            child.kill("SIGTERM");
            return;
          }
          pipeBridge(socket, child, onEnd, Math.max(1, deadline - Date.now()));
        },
        (error) => {
          onEnd(error instanceof Error ? error : new Error(String(error)));
          socket.destroy();
        },
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(local, () => {
        server.off("error", reject);
        resolve();
      });
    });
    return {
      remote,
      local,
      kind: "bridge",
      owner,
      close: async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(local, { force: true });
      },
    };
  }
}

class BridgeTimeoutError extends Error {}

/** Connects one half-open local socket to one SSH exec stream. */
export function pipeBridge(socket: Socket, child: ChildProcessWithoutNullStreams,
  onEnd: (error?: Error, stderrTail?: string) => void, handshakeTimeoutMs = 10_000): void {
  const marker = Buffer.from(`${BRIDGE_READY_LINE}\n`);
  const maxPrelude = 64 * 1024;
  let pending = Buffer.alloc(0);
  let stderr = Buffer.alloc(0);
  let live = false;
  let closed = false;
  let exited = false;
  const timer = setTimeout(() => end(new BridgeTimeoutError("SSH bridge handshake timed out")), handshakeTimeoutMs);
  timer.unref();

  function end(error?: Error, flush = false): void {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    socket.unpipe(child.stdin);
    if (flush && !socket.destroyed && !socket.writableFinished) {
      const deadline = setTimeout(() => socket.destroy(), 1_000);
      deadline.unref();
      socket.once("close", () => clearTimeout(deadline));
      socket.once("finish", () => socket.destroy());
      socket.end();
    } else {
      socket.destroy();
    }
    if (!exited && child.exitCode === null && !child.killed) child.kill("SIGTERM");
    onEnd(error, stderr.toString("utf8").trim() || undefined);
  }

  function toSocket(chunk: Buffer): void {
    if (closed || chunk.length === 0) return;
    if (!socket.write(chunk)) {
      child.stdout.pause();
      socket.once("drain", () => { if (!closed) child.stdout.resume(); });
    }
  }

  socket.pause();
  child.stderr.on("data", (chunk: Buffer) => {
    const limit = 4096;
    stderr = Buffer.concat([stderr, chunk.subarray(-limit)]).subarray(-limit);
  });
  child.stdout.on("data", (chunk: Buffer) => {
    if (live) { toSocket(chunk); return; }
    pending = Buffer.concat([pending, chunk]);
    const at = pending.indexOf(marker);
    if (at === -1 && pending.length <= maxPrelude) return;
    if (at === -1 || at > maxPrelude) { end(new Error("SSH bridge handshake exceeded its output limit")); return; }
    live = true;
    clearTimeout(timer);
    const rest = pending.subarray(at + marker.length);
    pending = Buffer.alloc(0);
    toSocket(rest);
    // stream.pipe applies stdin write/drain backpressure. EOF only closes that write half.
    socket.pipe(child.stdin, { end: false });
  });
  socket.once("end", () => child.stdin.end());
  child.stdout.once("end", () => {
    if (!live) end(new Error("SSH bridge closed before handshake"));
    // socket.end flushes all queued replies while the local read half remains open.
    else if (!closed) socket.end();
  });
  child.stdin.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED") {
      socket.unpipe(child.stdin);
      if (!closed && live) socket.resume();
    } else end(error, live);
  });
  const onChildError = (error: Error) => end(error, live);
  child.stdout.on("error", onChildError);
  child.stderr.on("error", onChildError);
  child.on("error", onChildError);
  child.once("close", (code, signal) => {
    exited = true;
    const error = code !== 0 ? new Error(`SSH bridge exited (${signal ?? code})`)
      : !live ? new Error("SSH bridge closed before handshake") : undefined;
    end(error, true);
  });
  socket.once("close", () => end());
  socket.on("error", end);
}
