import net from "node:net";
import { waitWithSignal } from "../wait-with-signal";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { HostRecord } from "../../shared/contracts";
import type { ResourceHandle } from "../../shared/uplink/contracts";
import { type HostBindingRegistry, mainHostBindings } from "../hosts/host-binding";
import {
  normalizeSurfaceHttpUrl,
  parseLoopbackHttpUrl,
  type SurfaceTunnelResolveResult,
} from "../../shared/surface-workbench";
import type { RemoteProcessSpawner, SshRouteOwner } from "../providers/ccmux/ssh-runner";

export interface ForwardLease {
  localPort: number;
  handle: Readonly<ResourceHandle>;
}

interface ActiveTunnel extends ForwardLease {
  key: string;
  hostId: string;
  child: ChildProcessWithoutNullStreams;
  legacyRefs: number;
  leases: Set<string>;
  releaseRoute(): void;
  checkedAt: number;
  health?: Promise<boolean>;
}

interface TunnelWaiter {
  resolve(tunnel: ActiveTunnel): void;
  reject(error: unknown): void;
}

interface PendingTunnel {
  hostId: string;
  handle: Readonly<ResourceHandle>;
  controller: AbortController;
  waiters: Set<TunnelWaiter>;
}

export function allocateLocalLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((closeErr) => {
        if (closeErr || port <= 0) reject(closeErr ?? new Error("Failed to allocate local port"));
        else resolve(port);
      });
    });
  });
}

function waitForLocalPortReady(
  port: number,
  child: ChildProcessWithoutNullStreams,
  signal: AbortSignal,
  timeoutMs = 8_000,
): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let settled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let socket: net.Socket | undefined;

    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(retry);
      signal.removeEventListener("abort", onAbort);
      child.off("exit", onExit);
      child.off("error", onError);
      socket?.destroy();
      if (error) reject(error);
      else resolve();
    };

    const deadline = setTimeout(() => {
      finish(new Error(`Timed out waiting for SSH local forward on 127.0.0.1:${port}`));
    }, timeoutMs);
    const onAbort = (): void => finish(signal.reason);
    const onExit = (code: number | null): void => {
      finish(new Error(`SSH port forward exited early (code ${code ?? "null"})`));
    };
    const onError = (error: Error): void => finish(error);

    signal.addEventListener("abort", onAbort, { once: true });
    child.once("exit", onExit);
    child.once("error", onError);

    const probe = (): void => {
      if (settled) return;
      const connection = net.createConnection({ host: "127.0.0.1", port });
      socket = connection;
      connection.once("connect", () => finish());
      connection.once("error", () => {
        if (settled) return;
        socket = undefined;
        connection.destroy();
        retry = setTimeout(probe, 140);
      });
    };

    probe();
  });
}

export class SshPortForwardManager {
  private readonly tunnels = new Map<string, ActiveTunnel>();
  private readonly pending = new Map<string, PendingTunnel>();
  private readonly ambiguousReleases = new Set<string>();
  private readonly retiredPorts = new Set<number>();
  private readonly unsubscribe: () => void;
  private disposed = false;

  constructor(
    private readonly spawner: RemoteProcessSpawner,
    readonly bindingRegistry: HostBindingRegistry = mainHostBindings,
  ) {
    this.unsubscribe = bindingRegistry.onInvalidated((hostId) => this.invalidateHost(hostId));
  }

  ensureForward(host: HostRecord, remotePort: number, signal?: AbortSignal): Promise<number> {
    return this.open(host, remotePort, signal, (tunnel) => {
      tunnel.legacyRefs += 1;
      return tunnel.localPort;
    });
  }

  acquireForward(host: HostRecord, remotePort: number, signal?: AbortSignal): Promise<ForwardLease> {
    return this.open(host, remotePort, signal, (tunnel) => {
      const leaseId = randomUUID();
      tunnel.leases.add(leaseId);
      return { localPort: tunnel.localPort, handle: Object.freeze({ ...tunnel.handle, leaseId }) };
    });
  }

  private async open<T>(
    host: HostRecord,
    remotePort: number,
    signal: AbortSignal | undefined,
    retain: (tunnel: ActiveTunnel) => T,
  ): Promise<T> {
    if (this.disposed) throw new Error("SSH port forward manager is disposed");
    signal?.throwIfAborted();
    if (!Number.isInteger(remotePort) || remotePort <= 0 || remotePort > 65535) {
      throw new Error(`Invalid remote port: ${remotePort}`);
    }
    this.bindingRegistry.observeTarget(host);
    const key = `${host.id}:${remotePort}`;
    const existing = this.tunnels.get(key);
    if (existing) {
      if (existing.child.exitCode === null && !existing.child.killed && !existing.child.signalCode &&
          this.bindingRegistry.isHandleCurrent(existing.handle)) {
        // Keep quick lease handoffs synchronous. A mux process can outlive its listener.
        if (Date.now() - existing.checkedAt < 10_000) return retain(existing);
        const health = existing.health ??= waitForLocalPortReady(
          existing.localPort, existing.child, new AbortController().signal, 500,
        ).then(() => true, () => false).finally(() => { existing.health = undefined; });
        const healthy = await waitWithSignal(health, signal);
        if (this.disposed || !this.bindingRegistry.isHandleCurrent(existing.handle)) throw new Error("SSH port forward was invalidated");
        if (this.tunnels.get(key) !== existing) {
          // Join a concurrent repair, but never revive a manually invalidated host.
          if (this.pending.has(key) || this.tunnels.has(key)) return this.open(host, remotePort, signal, retain);
          throw new Error("SSH port forward was invalidated");
        }
        if (healthy) {
          existing.checkedAt = Date.now();
          return retain(existing);
        }
      }
      this.retire(existing);
    }

    const existingStartup = this.pending.get(key);
    const startup: PendingTunnel = existingStartup ?? {
      hostId: host.id,
      handle: this.bindingRegistry.createHandle(host.id, randomUUID()),
      controller: new AbortController(),
      waiters: new Set(),
    };
    const tunnel = new Promise<ActiveTunnel>((resolve, reject) => {
      const onAbort = (): void => {
        startup.waiters.delete(waiter);
        waiter.reject(signal?.reason);
        if (startup.waiters.size === 0) this.cancelStartup(key, startup, signal?.reason);
      };
      const unsubscribe = (): void => signal?.removeEventListener("abort", onAbort);
      const waiter: TunnelWaiter = {
        resolve: (record) => {
          unsubscribe();
          resolve(record);
        },
        reject: (error) => {
          unsubscribe();
          reject(error);
        },
      };
      startup.waiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    if (!existingStartup) {
      this.pending.set(key, startup);
      void this.startForward(key, { ...host }, remotePort, startup);
    }
    const record = await tunnel;
    if (this.disposed) throw new Error("SSH port forward manager is disposed");
    if (this.tunnels.get(key) !== record || !this.bindingRegistry.isHandleCurrent(record.handle)) {
      throw new Error("SSH port forward was invalidated");
    }
    return retain(record);
  }

  private async startForward(key: string, host: HostRecord, remotePort: number, startup: PendingTunnel): Promise<void> {
    const { signal } = startup.controller;
    let child: ChildProcessWithoutNullStreams | undefined;
    let owner: SshRouteOwner | undefined;
    const invalidated = () => {
      if (this.pending.get(key) === startup) this.cancelStartup(key, startup, new Error("SSH route changed"));
    };
    const terminate = (): void => {
      const process = child;
      child = undefined;
      if (process?.exitCode === null) process.kill("SIGTERM");
    };
    try {
      // A page may still be polling a retired URL. Do not bind the new SSH
      // target there even if the OS immediately recycles the ephemeral port.
      let localPort = await allocateLocalLoopbackPort();
      for (let retry = 0; this.retiredPorts.has(localPort); retry += 1) {
        signal.throwIfAborted();
        if (retry >= 8) throw new Error("Could not allocate a fresh SSH forward port");
        localPort = await allocateLocalLoopbackPort();
      }
      signal.throwIfAborted();
      child = await this.spawner.spawnStream(
        host,
        ["sh", "-c", "while :; do sleep 3600; done"],
        {
          signal,
          onRoute: (route) => {
            owner = route;
            route.signal?.throwIfAborted();
            route.signal?.addEventListener("abort", invalidated, { once: true });
          },
          extraSshArgs: [
            "-o", "ExitOnForwardFailure=yes",
            "-L", `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
          ],
        },
      );
      if (signal.aborted) {
        // A late spawn can still emit a child-process error after cancellation.
        child.once("error", () => undefined);
        signal.throwIfAborted();
      }
      child.stdout.resume();
      child.stderr.resume();
      const ready = waitForLocalPortReady(localPort, child, signal, owner?.route === "uplink" ? 30_000 : 8_000);
      signal.addEventListener("abort", terminate, { once: true });
      await ready;
      signal.throwIfAborted();
      if (!this.bindingRegistry.isHandleCurrent(startup.handle)) throw new Error("SSH port forward was invalidated");
      if (child.killed || child.exitCode !== null || child.signalCode) throw new Error("SSH port forward exited");
      const routeSignal = owner?.signal;
      const retire = () => this.retire(record);
      const record: ActiveTunnel = {
        key,
        hostId: host.id,
        handle: startup.handle,
        localPort,
        child,
        legacyRefs: 0,
        leases: new Set(),
        releaseRoute: () => routeSignal?.removeEventListener("abort", retire),
        checkedAt: Date.now(),
      };
      this.tunnels.set(key, record);
      routeSignal?.addEventListener("abort", retire, { once: true });
      child.once("error", retire);
      child.once("exit", () => this.retire(record, false));
      child.once("close", () => this.retire(record, false));
      for (const waiter of startup.waiters) waiter.resolve(record);
    } catch (error) {
      terminate();
      for (const waiter of startup.waiters) waiter.reject(error);
    } finally {
      owner?.signal?.removeEventListener("abort", invalidated);
      signal.removeEventListener("abort", terminate);
      if (this.pending.get(key) === startup) this.pending.delete(key);
      startup.waiters.clear();
    }
  }

  private cancelStartup(key: string, startup: PendingTunnel, reason: unknown): void {
    this.pending.delete(key);
    startup.controller.abort(reason);
    for (const waiter of startup.waiters) waiter.reject(reason);
    startup.waiters.clear();
  }

  async resolveUrl(
    host: HostRecord | undefined,
    isLocal: boolean,
    rawUrl: string,
  ): Promise<SurfaceTunnelResolveResult> {
    const normalized = normalizeSurfaceHttpUrl(rawUrl);
    if (!normalized) {
      throw new Error("Only http:// and https:// URLs are supported");
    }
    if (host) this.bindingRegistry.observeTarget(host);
    if (!host || isLocal) {
      return {
        originalUrl: normalized,
        targetUrl: normalized,
        tunneled: false,
        hostId: host?.id ?? "local",
        hostName: host?.displayName,
      };
    }

    const loopback = parseLoopbackHttpUrl(normalized);
    if (!loopback) {
      return {
        originalUrl: normalized,
        targetUrl: normalized,
        tunneled: false,
        hostId: host.id,
        hostName: host.displayName,
      };
    }

    const localPort = await this.ensureForward(host, loopback.port);
    return {
      originalUrl: normalized,
      targetUrl: `${loopback.protocol}//127.0.0.1:${localPort}${loopback.pathAndQuery}`,
      tunneled: true,
      hostId: host.id,
      hostName: host.displayName,
      remotePort: loopback.port,
      localPort,
    };
  }

  release(hostId: string, remotePort: number, handle?: ResourceHandle): void {
    const key = `${hostId}:${remotePort}`;
    const tunnel = this.tunnels.get(key);
    if (!tunnel) return;
    if (handle) {
      if (handle.resourceId !== tunnel.handle.resourceId || handle.bindingId !== tunnel.handle.bindingId ||
          handle.bindingRevision !== tunnel.handle.bindingRevision || !handle.leaseId ||
          !tunnel.leases.delete(handle.leaseId)) return;
    } else {
      if (this.ambiguousReleases.has(key) || tunnel.legacyRefs === 0) return;
      tunnel.legacyRefs -= 1;
    }
    if (!tunnel.legacyRefs && !tunnel.leases.size) this.retire(tunnel);
  }

  private retire(tunnel: ActiveTunnel, terminate = true): void {
    if (this.tunnels.get(tunnel.key) !== tunnel) return;
    this.tunnels.delete(tunnel.key);
    tunnel.releaseRoute();
    // Old IPC only carries (hostId, remotePort). Once a retired owner can still
    // release this pair, no subsequent untagged release proves ownership.
    if (tunnel.legacyRefs) this.ambiguousReleases.add(tunnel.key);
    if (tunnel.legacyRefs || tunnel.leases.size) this.retiredPorts.add(tunnel.localPort);
    if (terminate && tunnel.child.exitCode === null) tunnel.child.kill("SIGTERM");
  }

  invalidateHost(hostId: string): void {
    for (const [key, startup] of this.pending) {
      if (startup.hostId === hostId) this.cancelStartup(key, startup, new Error("SSH port forward was invalidated"));
    }
    for (const tunnel of this.tunnels.values()) {
      if (tunnel.hostId === hostId) this.retire(tunnel);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    for (const [key, startup] of this.pending) {
      this.cancelStartup(key, startup, new Error("SSH port forward manager is disposed"));
    }
    for (const tunnel of this.tunnels.values()) {
      this.retire(tunnel);
    }
    this.tunnels.clear();
    this.ambiguousReleases.clear();
    this.retiredPorts.clear();
  }
}
