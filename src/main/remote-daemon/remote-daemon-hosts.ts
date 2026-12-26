// The Moshi daemons of remote hosts, one DaemonManager per host, for DaemonBackend. A host's daemon
// is deployed (installed and started over ssh) on first use, in the background: the host list does
// not wait for a first upload of the Node runtime, it shows its progress instead (notice()), and
// lists the host's daemon sessions once the daemon is reachable. Then the manager reconnects by
// itself after a dropped network or a closed ssh master (it deploys again, which finds the daemon
// running, and forwards its socket anew).
import { existsSync } from "node:fs";
import type { HostRecord } from "../../shared/contracts";
import { MCP_REVERSE_CAPABILITY } from "../../shared/mcp/mcp-bridge-protocol";
import { hostSessionKeeper, isLocalHost } from "../../shared/session-keeper";
import type { RemoteMcpProbeSummary } from "../../shared/settings/agent-hub-channels";
import { DaemonManager, type DaemonEndpoint, type ManagedTerminal } from "../daemon/daemon-manager";
import type { RemoteDaemonClients } from "../sessions/DaemonBackend";
import { RemoteDaemonArtifacts, remoteDaemonEngine, type RemoteDaemonEngine } from "./remote-daemon-artifacts";
import { RemoteDaemonEndpoints, type RemoteForwarding, type RemoteSocketTransport } from "./remote-daemon-endpoints";
import {
  RemoteDaemonInstaller,
  RemoteDaemonError,
  type RemoteDaemonProgress,
  type RemoteDaemonTransport,
  type RemoteHostProbe,
} from "./remote-daemon-installer";

export interface RemoteDaemonHostsOptions {
  transport: RemoteDaemonTransport & RemoteSocketTransport;
  /** The build to deploy (out/remote-daemon of build-remote-daemon.mjs). */
  artifactsDir: string;
  /** Moshi's profile name: each profile has its own daemon on a host. */
  profile: string;
  /** Private short directory on this Mac for forwarded sockets and token copies. */
  localDir: string;
  /** User this Mac's host record names (isLocalHost): that host's daemon runs here, not over ssh. */
  localUser: string | undefined;
  installRoot?: string;
  daemonEnv?: Record<string, string>;
  forwarding?: RemoteForwarding;
  engine?: RemoteDaemonEngine;
  /** The host lists daemon sessions (it keeps asking its daemon after a switch back to tmux). */
  hasDaemonSessions: (hostId: string) => boolean;
  /** A host's notice changed. */
  onChange: (hostId: string) => void;
  /** A deploy ended, reachable or failed: sync the host again to list its sessions or the error. */
  onDeployed?: (hostId: string) => void;
  /** Both channels are back after a disconnect. */
  onReconnected?: (hostId: string) => void;
  /** Stop the independent MCP connection when the host is closed. */
  onRelayClosed?: (hostId: string) => void;
  /** After a failed deploy, the next try waits this long (the error is shown meanwhile). */
  retryAfterMs?: number;
  now?: () => number;
}

type Entry = {
  key: string;
  host: HostRecord;
  manager: DaemonManager;
  endpoints: RemoteDaemonEndpoints;
  ready: boolean;
  starting?: Promise<void>;
  progress?: string;
  warning?: string;
  error?: string;
  failedAt?: number;
  execPath?: string;
  entryPath?: string;
  remoteHome?: string;
};

export type RemoteRelayEndpoint = Pick<DaemonEndpoint, "socketPath" | "tokenPath" | "runtimeDir" | "daemonVersion"> & {
  engine: RemoteDaemonEngine;
  relayOnly: boolean;
  execPath?: string;
  entryPath?: string;
  remoteHome?: string;
};

type RelayEntry = {
  key: string;
  endpoints?: RemoteDaemonEndpoints;
  opening?: Promise<RemoteRelayEndpoint>;
  endpoint?: RemoteRelayEndpoint;
  upgrade: boolean;
};

// The relay-specific installer API can land independently of these lifecycle changes.
type RelayInstaller = {
  ensure(host: HostRecord, profile: string, engine: RemoteDaemonEngine, options: { relayOnly: true }): ReturnType<RemoteDaemonInstaller["ensure"]>;
  probeReadOnly?(host: HostRecord, signal?: AbortSignal): Promise<RemoteMcpProbeSummary>;
};

const MIB = 1024 * 1024;

/** The status line of a deploy in progress, in Chinese like the rest of the host list. */
export function progressText(progress: RemoteDaemonProgress): string {
  switch (progress.phase) {
    case "probe":
      return "正在检查主机，准备后台进程…";
    case "upload-runtime":
      return `正在上传 Node 运行时（首次部署）${percent(progress.sent, progress.total)}，${(progress.sent / MIB).toFixed(1)} / ${(progress.total / MIB).toFixed(1)} MB`;
    case "upload-daemon":
      return `正在上传后台进程 ${percent(progress.sent, progress.total)}`;
    case "install":
      return "正在安装后台进程…";
    case "start":
      return "正在启动后台进程…";
  }
}

function percent(sent: number, total: number): string {
  return `${total > 0 ? Math.floor((sent * 100) / total) : 100}%`;
}

/**
 * A warning when sessions may not outlive the ssh session: logind ends a user's processes at
 * logout (KillUserProcesses=yes) unless the user lingers. Nothing on the host is changed.
 */
export function lingerWarning(probe: Pick<RemoteHostProbe, "killUserProcesses" | "linger" | "user">): string | undefined {
  if (!/^(yes|true|1|on)$/iu.test(probe.killUserProcesses.trim()) || probe.linger) return undefined;
  const user = probe.user || "当前用户";
  return `注意：这台主机的 systemd-logind 设置了 KillUserProcesses=yes，且用户 ${user} 没有开启 linger。SSH 全部断开后，系统可能结束后台进程和其中的会话。可请管理员执行 loginctl enable-linger ${user}，或改用 tmux。`;
}

function connectionKey(host: HostRecord): string {
  return [host.address.toLowerCase(), host.sshPort, host.username, host.privateKeyPath ?? "", host.authKind, host.authRef ?? ""].join("\0");
}

export class RemoteDaemonHosts implements RemoteDaemonClients {
  private readonly entries = new Map<string, Entry>();
  private readonly relays = new Map<string, RelayEntry>();
  private artifacts: RemoteDaemonArtifacts | null = null;

  constructor(private readonly options: RemoteDaemonHostsOptions) {}

  wanted(host: HostRecord): boolean {
    if (isLocalHost(host, this.options.localUser)) return false;
    return hostSessionKeeper(host, this.options.localUser) === "daemon" || this.options.hasDaemonSessions(host.id);
  }

  client(host: HostRecord): DaemonManager {
    return this.entry(host).manager;
  }

  async list(host: HostRecord, signal?: AbortSignal): Promise<ManagedTerminal[]> {
    const entry = this.entry(host);
    signal?.throwIfAborted();
    if (entry.ready) return entry.manager.listTerminals({ signal, snapshot: !!signal });
    const now = (this.options.now ?? Date.now)();
    if (entry.error && entry.failedAt !== undefined && now - entry.failedAt < (this.options.retryAfterMs ?? 30_000)) {
      throw new Error(entry.error);
    }
    this.deploy(entry);
    return [];
  }

  /** What the host list shows under the host: deploy progress, or a warning about the host. */
  notice(hostId: string): string | undefined {
    const entry = this.entries.get(hostId);
    if (!entry) return undefined;
    if (entry.starting && entry.progress) return entry.progress;
    return entry.warning;
  }

  /** How the host's daemon socket is reached, once decided ("master" forward or "bridge"). */
  forwarding(hostId: string): "master" | "bridge" | null {
    return this.entries.get(hostId)?.endpoints.forwarding ?? null;
  }

  async probeReadOnly(host: HostRecord, signal?: AbortSignal): Promise<RemoteMcpProbeSummary> {
    let artifacts: RemoteDaemonArtifacts;
    try {
      artifacts = this.loadArtifacts();
    } catch {
      return this.unavailableProbe("这个 Moshi 版本没有带远程后台进程（开发版请先运行 npm run build:remote-daemon）");
    }
    // Never fall back to probe(), which creates the remote installation root.
    const installer: RelayInstaller = this.installer(artifacts);
    signal?.throwIfAborted();
    return installer.probeReadOnly?.(host, signal) ?? this.unavailableProbe("这个 Moshi 版本不支持远程后台进程的只读预检");
  }

  async ensureRelay(host: HostRecord, options: { upgrade?: boolean; refresh?: boolean } = {}): Promise<RemoteRelayEndpoint> {
    if (isLocalHost(host, this.options.localUser)) throw new Error("远程知识库共享仅适用于远程主机");
    const key = connectionKey(host);
    const previous = this.relays.get(host.id);
    const upgrade = !!options.upgrade;
    if (previous?.key === key && !options.refresh && previous.opening) return previous.opening;

    const terminal = this.entries.get(host.id);
    const active = terminal?.key === key && hostSessionKeeper(host, this.options.localUser) === "daemon"
      ? this.activeTerminalPaths(terminal) : undefined;

    if (previous?.key === key && !options.refresh && previous.endpoint && (!upgrade || previous.endpoint.relayOnly)) {
      if (previous.endpoint.relayOnly) {
        if (existsSync(previous.endpoint.socketPath) && existsSync(previous.endpoint.tokenPath)) {
          return previous.endpoint;
        }
      } else if (
        active
        && previous.endpoint.socketPath === active.socketPath
        && previous.endpoint.daemonVersion === active.daemonVersion
        && this.hasShimMeta(previous.endpoint.engine, previous.endpoint)
      ) {
        return previous.endpoint;
      }
    }
    this.releaseRelay(host.id);
    const relay: RelayEntry = { key, upgrade };
    this.relays.set(host.id, relay);
    relay.opening = this.openRelay({ ...host }, relay, active ? terminal : undefined).then((endpoint) => {
      if (this.relays.get(host.id) !== relay) throw new Error("主机中继已关闭");
      relay.endpoint = endpoint;
      return endpoint;
    }).catch((error: unknown) => {
      if (this.relays.get(host.id) === relay) this.releaseRelay(host.id);
      throw error;
    }).finally(() => {
      relay.opening = undefined;
    });
    return relay.opening;
  }

  private activeTerminalPaths(terminal: Entry): DaemonEndpoint | undefined {
    const paths: DaemonEndpoint = terminal.manager.ownPaths;
    // Remote forwards supply an engine tag. The manager's fallback build paths have no forward.
    return paths.engine && existsSync(paths.socketPath) && existsSync(paths.tokenPath) ? paths : undefined;
  }

  private resolveTerminalMeta(terminal: Entry, active: DaemonEndpoint): { execPath?: string; entryPath?: string; remoteHome?: string } {
    const discovered = terminal.endpoints.shimMeta(active.socketPath);
    const engine = active.engine ?? "node";
    return {
      ...(terminal.remoteHome ? { remoteHome: terminal.remoteHome } : {}),
      ...(discovered?.execPath ?? terminal.execPath ? { execPath: discovered?.execPath ?? terminal.execPath } : {}),
      ...(engine === "node" && (discovered?.entryPath ?? terminal.entryPath)
        ? { entryPath: discovered?.entryPath ?? terminal.entryPath } : {}),
    };
  }

  private hasShimMeta(engine: RemoteDaemonEngine, meta?: { execPath?: string; entryPath?: string }): boolean {
    return Boolean(meta?.execPath && (engine === "rust" || meta.entryPath));
  }

  private async openRelay(host: HostRecord, relay: RelayEntry, terminal?: Entry): Promise<RemoteRelayEndpoint> {
    if (terminal) {
      const diagnostic = (await terminal.manager.listDaemonDiagnostics().catch(() => [])).find((row) => row.isCurrentOwn);
      if (this.relays.get(host.id) !== relay) throw new Error("主机中继已关闭");
      const active = this.activeTerminalPaths(terminal);
      if (active && diagnostic?.daemonVersion === active.daemonVersion && diagnostic.capabilities.includes(MCP_REVERSE_CAPABILITY)) {
        const meta = this.resolveTerminalMeta(terminal, active);
        if (this.hasShimMeta(active.engine ?? "node", meta)) {
          return this.relayEndpoint(active, false, meta);
        }
      }
    }

    const artifacts = this.loadArtifacts();
    const installer = this.installer(artifacts);
    const relayInstaller: RelayInstaller = installer;
    let ensuredMeta: { execPath?: string; entryPath?: string; remoteHome?: string } | undefined;
    const endpoints = new RemoteDaemonEndpoints({
      host: () => host,
      installer: {
        ensure: (target, profile, engine = installer.engine) => relayInstaller.ensure(target, profile, engine, { relayOnly: true }),
        endpoints: installer.endpoints.bind(installer),
        readToken: installer.readToken.bind(installer),
        cleanup: installer.cleanup.bind(installer),
      },
      transport: this.options.transport,
      profile: `${this.options.profile}-relay`,
      localDir: this.options.localDir,
      forwarding: this.options.forwarding,
      onEnsured: ({ probe, installation }) => {
        ensuredMeta = {
          remoteHome: probe.home,
          execPath: installation.bridge.kind === "rust" ? installation.bridge.executable : installation.bridge.nodePath,
          ...(installation.bridge.kind === "node" ? { entryPath: `${installation.versionDir}/daemon-entry.js` } : {}),
        };
      },
    });
    relay.endpoints = endpoints;
    const hasRust = Object.values(artifacts.manifest.targets).some((target) => target.rust);
    const engine = hasRust ? "rust" : "node";
    const paths = await endpoints.launchEngine(engine).catch((error: unknown) => {
      if (engine === "rust" && error instanceof RemoteDaemonError && error.code === "unsupported-arch"
        && this.relays.get(host.id) === relay) {
        return endpoints.launchEngine("node");
      }
      throw error;
    });
    return this.relayEndpoint(paths, true, ensuredMeta);
  }

  releaseRelay(hostId: string): void {
    const relay = this.relays.get(hostId);
    this.relays.delete(hostId);
    relay?.endpoints?.close();
  }

  private relayEndpoint(
    paths: DaemonEndpoint,
    relayOnly: boolean,
    meta?: { execPath?: string; entryPath?: string; remoteHome?: string },
  ): RemoteRelayEndpoint {
    const { socketPath, tokenPath, engine = "node", runtimeDir, daemonVersion } = paths;
    return {
      socketPath, tokenPath, engine, runtimeDir, daemonVersion, relayOnly,
      ...(meta?.execPath ? { execPath: meta.execPath } : {}),
      ...(meta?.entryPath ? { entryPath: meta.entryPath } : {}),
      ...(meta?.remoteHome ? { remoteHome: meta.remoteHome } : {}),
    };
  }

  private unavailableProbe(unsupportedReason: string): RemoteMcpProbeSummary {
    return {
      checkedAt: new Date((this.options.now ?? Date.now)()).toISOString(),
      os: "",
      arch: null,
      supported: false,
      unsupportedReason,
      claudeDetected: false,
      codexDetected: false,
      agyDetected: false,
    };
  }

  async directoryExists(host: HostRecord, path: string): Promise<boolean> {
    try {
      await this.options.transport.run(host, ["test", "-d", path], { timeoutMs: 15_000 });
      return true;
    } catch {
      return false;
    }
  }

  async gitRoot(host: HostRecord, cwd: string): Promise<string | undefined> {
    const { stdout } = await this.options.transport.run(host, ["git", "-C", cwd, "rev-parse", "--show-toplevel"], { timeoutMs: 8_000 });
    return stdout.trim() || undefined;
  }

  /** Moshi stops using the host's daemon (disconnect, edit, removal); the daemon keeps running. */
  close(hostId: string): void {
    const entry = this.entries.get(hostId);
    this.entries.delete(hostId);
    this.releaseRelay(hostId);
    entry?.manager.stop();
    this.options.onRelayClosed?.(hostId);
  }

  checkHealth(): void {
    for (const entry of this.entries.values()) entry.manager.checkHealth();
  }

  closeAll(): void {
    for (const hostId of new Set([...this.entries.keys(), ...this.relays.keys()])) this.close(hostId);
  }

  private deploy(entry: Entry): void {
    if (entry.starting) return;
    entry.progress = "正在检查主机，准备后台进程…";
    entry.starting = entry.manager
      .start()
      .then(
        () => {
          entry.ready = true;
          entry.error = undefined;
          entry.failedAt = undefined;
        },
        (error: unknown) => {
          entry.error = `后台进程部署失败：${error instanceof Error ? error.message : String(error)}`;
          entry.failedAt = (this.options.now ?? Date.now)();
        },
      )
      .finally(() => {
        entry.starting = undefined;
        entry.progress = undefined;
        if (this.entries.get(entry.host.id) === entry) {
          this.options.onChange(entry.host.id);
          this.options.onDeployed?.(entry.host.id);
        }
      });
    this.options.onChange(entry.host.id);
  }

  private loadArtifacts(): RemoteDaemonArtifacts {
    this.artifacts ??= RemoteDaemonArtifacts.loadSync(this.options.artifactsDir);
    return this.artifacts;
  }

  private installer(artifacts: RemoteDaemonArtifacts, onProgress?: (progress: RemoteDaemonProgress) => void): RemoteDaemonInstaller {
    return new RemoteDaemonInstaller({
      transport: this.options.transport,
      artifacts,
      engine: this.options.engine ?? remoteDaemonEngine(),
      installRoot: this.options.installRoot,
      daemonEnv: this.options.daemonEnv,
      onProgress,
    });
  }

  private entry(host: HostRecord): Entry {
    const key = connectionKey(host);
    const current = this.entries.get(host.id);
    if (current && current.key === key) {
      current.host = host;
      return current;
    }
    if (current) this.close(host.id);
    let artifacts: RemoteDaemonArtifacts;
    try {
      artifacts = this.loadArtifacts();
    } catch {
      throw new Error("这个 Moshi 版本没有带远程后台进程（开发版请先运行 npm run build:remote-daemon）");
    }
    let entry: Entry;
    const installer = this.installer(artifacts, (progress) => {
      const text = progressText(progress);
      if (!entry || entry.progress === text) return;
      entry.progress = text;
      this.options.onChange(entry.host.id);
    });
    const endpoints = new RemoteDaemonEndpoints({
      host: () => entry.host,
      installer,
      transport: this.options.transport,
      profile: this.options.profile,
      localDir: this.options.localDir,
      prepareBeforeDiscovery: artifacts.manifest.schema === 1 && installer.engine === "node",
      ...(this.options.forwarding ? { forwarding: this.options.forwarding } : {}),
      onEnsured: ({ probe, installation }) => {
        entry.remoteHome = probe.home;
        entry.execPath = installation.bridge.kind === "rust" ? installation.bridge.executable : installation.bridge.nodePath;
        entry.entryPath = installation.bridge.kind === "node" ? `${installation.versionDir}/daemon-entry.js` : undefined;
        const warning = lingerWarning(probe);
        if (entry.warning !== warning) {
          entry.warning = warning;
          this.options.onChange(entry.host.id);
        }
      },
    });
    const manager = new DaemonManager({
      endpoints,
      runtimeDir: `${this.options.installRoot ?? "~/.moshi/daemon"}/run/${this.options.profile}`,
      daemonVersion: installer.version,
      ...(artifacts.manifest.schema === 2 ? { appVersion: artifacts.manifest.version } : {}),
      engine: installer.engine,
      newSessionTargetEngine: installer.engine,
      entryPath: "",
    });
    entry = { key, host, manager, endpoints, ready: false };
    // Once deployed, a dropped connection is the manager's to restore; it reconnects on its own.
    manager.onReconnected(() => {
      if (this.entries.get(host.id) === entry) this.options.onReconnected?.(host.id);
    });
    this.entries.set(host.id, entry);
    return entry;
  }
}
