/*
 * Adapted from Orca (https://github.com/stablyai/orca) 0f25432f, src/main/managed-server/install/
 * orcad-remote-deploy.ts and orcad-remote-install.ts (the probe, lock, upload, verify, promote and
 * launch sequence).
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 *
 * Installs and starts immutable daemon builds over system SSH. Linux Node builds share a pinned
 * runtime and upload it only when needed. Rust builds for Linux and macOS use a single executable.
 * DaemonManager handles adoption and session ownership. The install lock protects publication,
 * launch and pruning while a running daemon keeps its files and its own bridge executable.
 */
import { randomBytes } from "node:crypto";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteMcpProbeSummary } from "../../shared/settings/agent-hub-channels";
import type { RemoteCommandRunner } from "../remote";
import type { UploadOptions } from "../providers/ccmux/keychain-ssh-runner";
import type { DaemonReadyMessage } from "../../daemon/daemon-main";
import { compareDaemonVersions } from "../../daemon/daemon-paths";
import type { DaemonEndpointId } from "../daemon/daemon-manager";
import type { BridgeSpec } from "./remote-daemon-endpoints";
import {
  RemoteDaemonArtifacts,
  remoteEndpointName,
  remoteDaemonEngine,
  remoteDaemonVersion,
  type RemoteDaemonEngine,
  type RemoteNodeRuntime,
  type RemoteDaemonTarget,
  type RemoteDaemonTargetFiles,
} from "./remote-daemon-artifacts";
import {
  CLEANUP_SCRIPT,
  ENDPOINTS_SCRIPT,
  HEARTBEAT_SCRIPT,
  INSTALL_RUNTIME_SCRIPT,
  INSTALL_VERSION_SCRIPT,
  LIST_SCRIPT,
  LOCK_SCRIPT,
  PROBE_READONLY_SCRIPT,
  PROBE_SCRIPT,
  PRUNE_SCRIPT,
  START_SCRIPT,
  STATUS_SCRIPT,
  STOP_SCRIPT,
  TOKEN_SCRIPT,
  UNLOCK_SCRIPT,
  parseScriptOutput,
  type ScriptLine,
} from "./remote-daemon-scripts";

/** Where the daemon is installed on a host unless configured otherwise. */
export const DEFAULT_REMOTE_DAEMON_ROOT = "~/.moshi/daemon";

export type RemoteDaemonTransport = RemoteCommandRunner & {
  uploadFile(host: HostRecord, localPath: string, remotePath: string, options?: UploadOptions): Promise<void>;
};

/** Where an ensure() or install() is, for a status line. */
export type RemoteDaemonProgress =
  | { phase: "probe" | "install" | "start" }
  | { phase: "upload-runtime" | "upload-daemon"; sent: number; total: number };

/** A running daemon of a profile, as its ready line names it (null: started elsewhere). */
export type RemoteDaemonEndpoint = {
  endpointName: string;
  installId: string;
  appVersion?: string;
  engine: RemoteDaemonEngine;
  runtimeDir: string;
  versionDir?: string;
  state: "live" | "unknown";
  pid: number | null;
  nonce: string | null;
  ready: DaemonReadyMessage | null;
  readonly bridge: BridgeSpec | null;
};

export type RemoteDaemonErrorCode =
  | "bad-root"
  | "bad-profile"
  | "bad-artifact"
  | "unsupported-os"
  | "unsupported-arch"
  | "unsupported-libc"
  | "glibc-too-old"
  | "not-writable"
  | "noexec"
  | "low-disk"
  | "missing-tool"
  | "lock-busy"
  | "checksum-mismatch"
  | "unpack-failed"
  | "node-failed"
  | "executable-failed"
  | "pty-failed"
  | "runtime-missing"
  | "version-conflict"
  | "not-installed"
  | "occupied"
  | "start-failed"
  | "start-timeout"
  | "not-a-daemon"
  | "not-running"
  | "protocol";

export class RemoteDaemonError extends Error {
  constructor(
    readonly code: RemoteDaemonErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RemoteDaemonError";
  }
}

export type RemoteHostProbe = {
  os: string;
  /** uname -m as reported. */
  machine: string;
  /** x64 or arm64 when supported. */
  arch: "x64" | "arm64" | null;
  libc: { kind: "glibc" | "musl" | "unknown"; version: string | null; raw: string };
  home: string;
  user: string;
  /** The install root with ~ resolved. */
  root: string;
  writable: boolean;
  exec: boolean;
  freeKb: number | null;
  tools: string[];
  /** logind's KillUserProcesses as configured ("unset" when no file sets it). */
  killUserProcesses: string;
  linger: boolean;
  installedVersions: string[];
  runtimes: string[];
};

type RemoteHostFacts = Pick<RemoteHostProbe, "os" | "machine" | "arch" | "libc" | "home" | "root" | "installedVersions">;

export type RemoteHostReadOnlyProbe = RemoteHostFacts & RemoteMcpProbeSummary & {
  runningDaemons: Array<{ profile: string; endpointName: string; pid: number }>;
};

type RemoteDaemonStartOptions = { relayOnly?: boolean };

export type RemoteDaemonInstallation = {
  root: string;
  target: RemoteDaemonTarget;
  version: string;
  protocolVersion: number;
  endpointName: string;
  versionDir: string;
  installId: string;
  appVersion: string;
  engine: RemoteDaemonEngine;
  readonly bridge: BridgeSpec;
  /** What this call uploaded (false: already installed). */
  uploaded: { runtime: boolean; daemon: boolean };
};

export type RemoteDaemonStart = {
  /** started: this call launched it; running: a daemon of this version already served the profile. */
  status: "started" | "running";
  ready: DaemonReadyMessage;
  runtimeDir: string;
  logPath: string;
};

export type RemoteDaemonListing = {
  installedVersions: string[];
  runtimes: string[];
  daemons: { profile: string; endpointName: string; pid: number | null; alive: boolean }[];
};

export type RemoteDaemonInstallerOptions = {
  transport: RemoteDaemonTransport;
  artifacts: RemoteDaemonArtifacts;
  engine?: RemoteDaemonEngine;
  /** Absolute, or starting with ~/ (the remote user's home). Default ~/.moshi/daemon. */
  installRoot?: string;
  /** How long to wait for another client's install lock. */
  lockTimeoutMs?: number;
  lockRetryMs?: number;
  /** A lock older than this is taken over (an install that died). */
  lockStaleMinutes?: number;
  /** How often the lock holder refreshes the lock. */
  heartbeatMs?: number;
  startTimeoutSeconds?: number;
  /** Extra environment for the daemon, NAME=value (tests point HOME at a scratch directory). */
  daemonEnv?: Record<string, string>;
  /** Progress of probe, uploads, install and start. */
  onProgress?: (progress: RemoteDaemonProgress) => void;
  /** An upload that sends nothing for this long fails (default 60 s); in all, uploadTimeoutMs (default 30 min). */
  uploadIdleTimeoutMs?: number;
  uploadTimeoutMs?: number;
  /** Free space the install needs beyond the uploads, in KiB. */
  spareKb?: number;
  sleep?: (ms: number) => Promise<void>;
  token?: () => string;
};

const PROFILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const COMMAND_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 180_000;

export function parseGlibcVersion(raw: string): RemoteHostProbe["libc"] {
  if (/musl/iu.test(raw)) {
    const version = /(\d+\.\d+(?:\.\d+)?)/u.exec(raw)?.[1] ?? null;
    return { kind: "musl", version, raw };
  }
  const match = /(?:glibc|GNU libc|GLIBC)[^\d]*(\d+\.\d+)/u.exec(raw) ?? /(\d+\.\d+)\s*$/u.exec(raw.trim());
  if (match && /glibc|gnu|ldd/iu.test(raw)) return { kind: "glibc", version: match[1], raw };
  return { kind: "unknown", version: null, raw };
}

export function archFromMachine(machine: string): "x64" | "arm64" | null {
  if (machine === "x86_64" || machine === "amd64") return "x64";
  if (machine === "aarch64" || machine === "arm64") return "arm64";
  return null;
}

export function targetForProbe(os: string, arch: "x64" | "arm64" | null): RemoteDaemonTarget | null {
  if (!arch) return null;
  if (os === "Linux") return `linux-${arch}`;
  if (os === "Darwin") return `darwin-${arch}`;
  return null;
}

function effectiveEngine(os: string, engine: RemoteDaemonEngine): RemoteDaemonEngine {
  return os === "Darwin" ? "rust" : engine;
}

function compareDotted(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

function first(lines: ScriptLine[], key: string): ScriptLine | undefined {
  return lines.find((line) => line.key === key);
}

function all(lines: ScriptLine[], key: string): string[] {
  return lines.filter((line) => line.key === key).map((line) => line.rest);
}

/** Throws the script's own error line, if it printed one. */
function throwScriptError(lines: ScriptLine[]): void {
  const error = first(lines, "error");
  if (!error) return;
  const [code, ...message] = error.values;
  throw new RemoteDaemonError((code as RemoteDaemonErrorCode) ?? "protocol", message.join(" ") || code || "remote script failed");
}

export function parseProbe(stdout: string): RemoteHostProbe {
  const lines = parseScriptOutput(stdout);
  throwScriptError(lines);
  if (!first(lines, "done")) throw new RemoteDaemonError("protocol", "the host probe did not finish");
  const value = (key: string): string => first(lines, key)?.rest ?? "";
  const machine = value("arch");
  const freeKb = Number.parseInt(value("free-kb"), 10);
  return {
    os: value("os"),
    machine,
    arch: archFromMachine(machine),
    libc: parseGlibcVersion(value("libc")),
    home: value("home"),
    user: value("user"),
    root: value("root"),
    writable: value("writable") === "yes",
    exec: value("exec") === "yes",
    freeKb: Number.isFinite(freeKb) ? freeKb : null,
    tools: all(lines, "tool"),
    killUserProcesses: value("kill-user-processes") || "unset",
    linger: value("linger") === "yes",
    installedVersions: all(lines, "installed"),
    runtimes: all(lines, "runtime"),
  };
}

function parseReady(json: string): DaemonReadyMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new RemoteDaemonError("protocol", "the daemon's ready line is not JSON");
  }
  const ready = parsed as Partial<DaemonReadyMessage>;
  if (
    !ready ||
    ready.type !== "ready" ||
    typeof ready.pid !== "number" ||
    typeof ready.socketPath !== "string" ||
    typeof ready.tokenPath !== "string" ||
    typeof ready.daemonVersion !== "string" ||
    typeof ready.protocolVersion !== "number"
  ) {
    throw new RemoteDaemonError("protocol", "the daemon's ready line is incomplete");
  }
  return ready as DaemonReadyMessage;
}

export class RemoteDaemonInstaller {
  readonly installRoot: string;
  readonly engine: RemoteDaemonEngine;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly newToken: () => string;

  constructor(private readonly options: RemoteDaemonInstallerOptions) {
    const root = options.installRoot ?? DEFAULT_REMOTE_DAEMON_ROOT;
    if (!root || /[\0\r\n]/u.test(root) || !(root.startsWith("/") || root === "~" || root.startsWith("~/"))) {
      throw new RemoteDaemonError("bad-root", "The install root must be absolute or start with ~/");
    }
    for (const name of Object.keys(options.daemonEnv ?? {})) {
      if (!ENV_NAME.test(name)) throw new RemoteDaemonError("bad-root", `Bad environment variable name ${name}`);
    }
    this.installRoot = root;
    this.engine = options.engine ?? remoteDaemonEngine();
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.newToken = options.token ?? (() => randomBytes(8).toString("hex"));
  }

  get version(): string {
    const manifest = this.options.artifacts.manifest;
    return manifest.schema === 1 ? remoteDaemonVersion(manifest) : manifest.version;
  }

  isCurrentBuild(id: Pick<DaemonEndpointId, "engine" | "buildId">): boolean {
    if (this.options.artifacts.manifest.schema === 1) return id.engine === "node" && compareDaemonVersions(id.buildId, this.version) >= 0;
    return Object.values(this.options.artifacts.manifest.targets)
      .some((target) => target[id.engine]?.installId === id.buildId);
  }

  private async script(
    host: HostRecord,
    source: string,
    args: readonly string[],
    timeoutMs = COMMAND_TIMEOUT_MS,
    root = this.installRoot,
    signal?: AbortSignal,
  ): Promise<ScriptLine[]> {
    // Keep the allowlist local to these exact scripts. Installation, locks, cleanup
    // and process control have unknown outcomes when SSH loses the reply.
    const retryableRead = [ENDPOINTS_SCRIPT, TOKEN_SCRIPT, PROBE_READONLY_SCRIPT, LIST_SCRIPT].includes(source);
    const result = await this.options.transport.run(host, ["sh", "-c", source, "moshi-remote-daemon", root, ...args], { timeoutMs, retryableRead, signal });
    const lines = parseScriptOutput(result.stdout);
    throwScriptError(lines);
    return lines;
  }

  /** What the host is and whether the daemon can be installed there. Creates the install root. */
  async probe(host: HostRecord): Promise<RemoteHostProbe> {
    this.options.onProgress?.({ phase: "probe" });
    const result = await this.options.transport.run(host, ["sh", "-c", PROBE_SCRIPT, "moshi-remote-daemon", this.installRoot], { timeoutMs: COMMAND_TIMEOUT_MS });
    return parseProbe(result.stdout);
  }

  /** Probe existing host state without creating the install root or checking write access. */
  async probeReadOnly(host: HostRecord, signal?: AbortSignal): Promise<RemoteHostReadOnlyProbe> {
    this.options.onProgress?.({ phase: "probe" });
    const lines = await this.script(host, PROBE_READONLY_SCRIPT, [], COMMAND_TIMEOUT_MS, this.installRoot, signal);
    if (!first(lines, "done")) throw new RemoteDaemonError("protocol", "the host probe did not finish");
    const value = (key: string): string => first(lines, key)?.rest ?? "";
    const machine = value("arch");
    const agents = all(lines, "agent");
    const facts: RemoteHostFacts = {
      os: value("os"),
      machine,
      arch: archFromMachine(machine),
      libc: parseGlibcVersion(value("libc")),
      home: value("home"),
      root: value("root"),
      installedVersions: all(lines, "installed"),
    };
    const target = targetForProbe(facts.os, facts.arch);
    const engine = effectiveEngine(facts.os, target && this.options.artifacts.manifest.targets[target]?.rust ? "rust" : "node");
    const unsupported = this.unsupportedReason(facts, engine);
    return {
      ...facts,
      checkedAt: new Date().toISOString(),
      supported: !unsupported,
      ...(unsupported ? { unsupportedReason: unsupported.message } : { daemonEngine: engine }),
      claudeDetected: agents.includes("claude"),
      codexDetected: agents.includes("codex"),
      agyDetected: agents.includes("agy"),
      runningDaemons: lines.filter(({ key }) => key === "running").map(({ values: [profile, endpointName, pid] }) => ({
        profile, endpointName, pid: Number(pid),
      })),
    };
  }

  /** Why this host cannot take this build, or null. */
  unsupportedReason(probe: RemoteHostProbe | RemoteHostFacts, engine = this.engine): RemoteDaemonError | null {
    const manifest = this.options.artifacts.manifest;
    if (probe.os !== "Linux" && probe.os !== "Darwin") {
      return new RemoteDaemonError("unsupported-os", `The Moshi daemon runs on Linux and macOS hosts; this one is ${probe.os || "unknown"}`);
    }
    if (!probe.arch) return new RemoteDaemonError("unsupported-arch", `CPU architecture ${probe.machine || "unknown"} is not supported (x86_64, aarch64, arm64)`);
    const target = targetForProbe(probe.os, probe.arch)!;
    const resolvedEngine = effectiveEngine(probe.os, engine);
    if (probe.os === "Darwin" && !Object.keys(manifest.targets).some((name) => name.startsWith("darwin-"))) {
      return new RemoteDaemonError("unsupported-os", `This Moshi build has no remote daemon for macOS (${target})`);
    }
    if (!manifest.targets[target]?.[resolvedEngine]) {
      return new RemoteDaemonError("unsupported-arch", `This Moshi build has no ${target} ${resolvedEngine} daemon`);
    }
    if (resolvedEngine === "node") {
      if (probe.libc.kind === "musl") return new RemoteDaemonError("unsupported-libc", "The Node daemon requires glibc (use the Rust daemon on musl hosts)");
      if (probe.libc.kind !== "glibc" || !probe.libc.version) return new RemoteDaemonError("unsupported-libc", `Could not tell the host's C library (${probe.libc.raw || "no output"})`);
      const floor = manifest.glibcFloor!;
      if (compareDotted(probe.libc.version, floor) < 0) {
        return new RemoteDaemonError("glibc-too-old", `glibc ${probe.libc.version} is older than ${floor}, which the daemon's Node needs`);
      }
    }
    if (!("writable" in probe)) return null;
    if (!probe.writable) return new RemoteDaemonError("not-writable", `${probe.root} is not writable`);
    if (!probe.exec) return new RemoteDaemonError("noexec", `Programs cannot run from ${probe.root} (noexec mount?); choose another install root`);
    for (const tool of ["tar", "gzip", "sha256"]) {
      if (!probe.tools.includes(tool)) return new RemoteDaemonError("missing-tool", tool === "sha256" ? "No sha256sum, shasum or openssl on the host" : `${tool} is not installed on the host`);
    }
    return null;
  }

  /** Install this build on the host (only what is missing) under the install lock. */
  async install(host: HostRecord, probed?: RemoteHostProbe): Promise<RemoteDaemonInstallation> {
    const probe = probed ?? (await this.probe(host));
    const plan = this.plan(probe);
    const state = await this.status(host, plan);
    if (state.runtime && state.version) return plan.installation;
    this.checkDisk(probe, plan, state);
    await this.withLock(host, plan.installation.root, (token) => this.installMissing(host, plan, token));
    return plan.installation;
  }

  private plan(probe: RemoteHostProbe, engine = this.engine): { installation: RemoteDaemonInstallation; files: RemoteDaemonTargetFiles } {
    const resolvedEngine = effectiveEngine(probe.os, engine);
    const unsupported = this.unsupportedReason(probe, resolvedEngine);
    if (unsupported) throw unsupported;
    const manifest = this.options.artifacts.manifest;
    const target = targetForProbe(probe.os, probe.arch)!;
    const files = this.options.artifacts.target(target, resolvedEngine);
    // Paths are passed resolved: the upload writes to its path literally.
    const root = probe.root;
    const installId = files.installId;
    const versionDir = `${root}/versions/${installId}`;
    return {
      files,
      installation: {
        root,
        target,
        version: installId,
        installId,
        appVersion: manifest.version,
        engine: resolvedEngine,
        protocolVersion: manifest.protocolVersion,
        endpointName: remoteEndpointName({ version: installId, protocolVersion: manifest.protocolVersion }),
        versionDir,
        bridge: files.engine === "node" ? { kind: "node", nodePath: `${root}/runtimes/${files.runtime.dirName}/bin/node` }
          : { kind: "rust", executable: `${versionDir}/moshi-daemon` },
        uploaded: { runtime: false, daemon: false },
      },
    };
  }

  private async status(host: HostRecord, { installation, files }: ReturnType<RemoteDaemonInstaller["plan"]>): Promise<{ runtime: boolean; version: boolean }> {
    const lines = await this.script(host, STATUS_SCRIPT, [files.runtime?.dirName ?? "", files.runtime?.executableSha256 ?? "", installation.installId, files.daemon.sha256, files.engine], COMMAND_TIMEOUT_MS, installation.root);
    return { runtime: first(lines, "runtime")?.rest === "ready", version: first(lines, "version")?.rest === "ready" };
  }

  private checkDisk(probe: RemoteHostProbe, { files }: ReturnType<RemoteDaemonInstaller["plan"]>, state: { runtime: boolean; version: boolean }): void {
    const needKb = Math.ceil(((state.runtime ? 0 : (files.runtime?.size ?? 0) * 4) + (state.version ? 0 : files.daemon.size * 6)) / 1024) + (this.options.spareKb ?? 64 * 1024);
    if (probe.freeKb !== null && probe.freeKb < needKb) {
      throw new RemoteDaemonError("low-disk", `${probe.root} has ${Math.floor(probe.freeKb / 1024)} MiB free; the install needs about ${Math.ceil(needKb / 1024)} MiB`);
    }
  }

  /** Under the lock: install what is still missing (another client may have finished meanwhile). */
  private async installMissing(host: HostRecord, plan: ReturnType<RemoteDaemonInstaller["plan"]>, token: string): Promise<void> {
    const { installation, files } = plan;
    const state = await this.status(host, plan);
    if (files.runtime && !state.runtime) {
      await this.installRuntime(host, installation.root, token, files.runtime, this.options.artifacts.manifest.nodeVersion!);
      installation.uploaded.runtime = true;
    }
    if (!state.version) {
      await this.installVersion(host, installation, token, files);
      installation.uploaded.daemon = true;
    }
  }

  /**
   * Run `work` holding the install lock, refreshed every heartbeatMs so a slow upload is never
   * taken for a dead install; released (only if still ours) afterwards.
   */
  private async withLock<T>(host: HostRecord, root: string, work: (token: string) => Promise<T>): Promise<T> {
    const token = this.newToken();
    await this.lock(host, root, token);
    const heartbeat = setInterval(() => {
      void this.script(host, HEARTBEAT_SCRIPT, [token], COMMAND_TIMEOUT_MS, root).catch(() => undefined);
    }, this.options.heartbeatMs ?? 60_000);
    heartbeat.unref?.();
    try {
      return await work(token);
    } finally {
      clearInterval(heartbeat);
      await this.script(host, UNLOCK_SCRIPT, [token], COMMAND_TIMEOUT_MS, root).catch(() => undefined);
    }
  }

  private async lock(host: HostRecord, root: string, token: string): Promise<void> {
    const deadline = Date.now() + (this.options.lockTimeoutMs ?? 5 * 60_000);
    let owner = "";
    for (;;) {
      const lines = await this.script(host, LOCK_SCRIPT, [token, String(this.options.lockStaleMinutes ?? 20)], COMMAND_TIMEOUT_MS, root);
      if (first(lines, "acquired")) return;
      owner = first(lines, "busy")?.rest ?? "";
      if (Date.now() >= deadline) break;
      await this.sleep(this.options.lockRetryMs ?? 1_000);
    }
    throw new RemoteDaemonError("lock-busy", `Another install holds ${root}/.install-lock${owner ? ` (owner ${owner})` : ""}`);
  }

  private async upload(host: HostRecord, local: string, remote: string, phase: "upload-runtime" | "upload-daemon"): Promise<void> {
    let reported = -1;
    await this.options.transport.uploadFile(host, local, remote, {
      idleTimeoutMs: this.options.uploadIdleTimeoutMs ?? 60_000,
      timeoutMs: this.options.uploadTimeoutMs ?? 30 * 60_000,
      onProgress: (sent, total) => {
        // A whole percent at most, so a status line is not redrawn per chunk.
        const percent = total > 0 ? Math.floor((sent * 100) / total) : 100;
        if (percent === reported) return;
        reported = percent;
        this.options.onProgress?.({ phase, sent, total });
      },
    });
  }

  private async installRuntime(host: HostRecord, root: string, token: string, runtime: RemoteNodeRuntime, nodeVersion: string): Promise<void> {
    const local = await this.options.artifacts.verifiedPath(runtime);
    const remote = `${root}/staging/${token}.node.tar.gz`;
    await this.upload(host, local, remote, "upload-runtime");
    this.options.onProgress?.({ phase: "install" });
    await this.script(host, INSTALL_RUNTIME_SCRIPT, [token, remote, runtime.sha256, runtime.dirName, runtime.executableSha256, nodeVersion], INSTALL_TIMEOUT_MS, root);
  }

  private async installVersion(host: HostRecord, { root, installId, appVersion }: RemoteDaemonInstallation, token: string, files: RemoteDaemonTargetFiles): Promise<void> {
    const local = await this.options.artifacts.verifiedPath(files.daemon);
    const remote = `${root}/staging/${token}.daemon.tar.gz`;
    await this.upload(host, local, remote, "upload-daemon");
    this.options.onProgress?.({ phase: "install" });
    await this.script(host, INSTALL_VERSION_SCRIPT, [token, remote, files.daemon.sha256, installId, files.runtime?.dirName ?? "", files.engine, files.executableSha256 ?? "", appVersion], INSTALL_TIMEOUT_MS, root);
  }

  /**
   * Start this build's daemon for one Moshi profile (each profile has its own runtime directory,
   * so a development build never retires a release build's daemon), or report the one already
   * serving it. Under the install lock, so prune() cannot remove the version meanwhile.
   */
  async start(host: HostRecord, installation: RemoteDaemonInstallation, profile: string): Promise<RemoteDaemonStart> {
    if (!PROFILE.test(profile)) throw new RemoteDaemonError("bad-profile", `Bad profile name ${profile}`);
    return this.withLock(host, installation.root, () => this.startLocked(host, installation, profile));
  }

  private async startLocked(host: HostRecord, installation: RemoteDaemonInstallation, profile: string, options?: RemoteDaemonStartOptions): Promise<RemoteDaemonStart> {
    this.options.onProgress?.({ phase: "start" });
    const env = Object.entries(this.options.daemonEnv ?? {}).map(([name, value]) => `${name}=${value}`);
    const timeout = this.options.startTimeoutSeconds ?? 15;
    const lines = await this.script(
      host,
      START_SCRIPT,
      [this.newToken(), installation.version, profile, installation.endpointName, String(timeout), installation.appVersion,
        ...(options?.relayOnly ? ["--relay-only"] : []), ...env],
      (timeout + 30) * 1000,
      installation.root,
    );
    const started = first(lines, "started") ?? first(lines, "running");
    if (!started) throw new RemoteDaemonError("protocol", "the start script reported nothing");
    const runtimeDir = `${installation.root}/run/${profile}`;
    const ready = parseReady(started.rest);
    if (ready.daemonVersion !== installation.installId || ready.protocolVersion !== installation.protocolVersion) {
      throw new RemoteDaemonError("protocol", "the daemon announced a different installation or protocol");
    }
    return {
      status: started.key === "started" ? "started" : "running",
      ready,
      runtimeDir,
      logPath: `${runtimeDir}/${installation.endpointName}.log`,
    };
  }

  /**
   * Probe, install what is missing, and start (or find) the daemon for the profile, all under one
   * hold of the install lock: nothing can remove the version between its install and its start.
   */
  async ensure(host: HostRecord, profile: string, engine = this.engine, options?: RemoteDaemonStartOptions): Promise<{ probe: RemoteHostProbe; installation: RemoteDaemonInstallation; start: RemoteDaemonStart }> {
    if (!PROFILE.test(profile)) throw new RemoteDaemonError("bad-profile", `Bad profile name ${profile}`);
    const probe = await this.probe(host);
    const plan = this.plan(probe, engine);
    const state = await this.status(host, plan);
    if (!state.runtime || !state.version) this.checkDisk(probe, plan, state);
    const start = await this.withLock(host, plan.installation.root, async (token) => {
      await this.installMissing(host, plan, token);
      return this.startLocked(host, plan.installation, profile, options);
    });
    return { probe, installation: plan.installation, start };
  }

  /**
   * Probe and install the configured build without starting it. Legacy Node packages prepare
   * before adopting another build so an eventual upgrade is ready to launch.
   */
  async prepare(host: HostRecord, profile: string): Promise<{ probe: RemoteHostProbe; installation: RemoteDaemonInstallation }> {
    if (!PROFILE.test(profile)) throw new RemoteDaemonError("bad-profile", `Bad profile name ${profile}`);
    const probe = await this.probe(host);
    const plan = this.plan(probe);
    const state = await this.status(host, plan);
    if (!state.runtime || !state.version) {
      this.checkDisk(probe, plan, state);
      await this.withLock(host, plan.installation.root, (token) => this.installMissing(host, plan, token));
    }
    return { probe, installation: plan.installation };
  }

  /** Stop one version's daemon of a profile (its terminals end). Default: this build's version. */
  async stop(host: HostRecord, profile: string, version?: string, graceSeconds = 5): Promise<{ stopped: boolean; pid: number | null; killed: boolean }> {
    if (!PROFILE.test(profile)) throw new RemoteDaemonError("bad-profile", `Bad profile name ${profile}`);
    const manifest = this.options.artifacts.manifest;
    const installId = version ?? (manifest.schema === 1 ? this.version : this.plan(await this.probe(host)).installation.installId);
    const name = remoteEndpointName({ version: installId, protocolVersion: manifest.protocolVersion });
    const lines = await this.script(host, STOP_SCRIPT, [profile, name, String(graceSeconds)], (graceSeconds + 30) * 1000);
    const stopped = first(lines, "stopped");
    if (!stopped) return { stopped: false, pid: null, killed: false };
    return { stopped: true, pid: Number(stopped.values[0]) || null, killed: stopped.values[1] === "killed" };
  }

  /** The running daemons of a profile (this build's and others), with their ready lines. */
  async endpoints(host: HostRecord, profile: string): Promise<RemoteDaemonEndpoint[]> {
    if (!PROFILE.test(profile)) throw new RemoteDaemonError("bad-profile", `Bad profile name ${profile}`);
    const lines = await this.script(host, ENDPOINTS_SCRIPT, [profile]);
    const root = first(lines, "root")?.rest;
    if (!root || !first(lines, "done")) throw new RemoteDaemonError("protocol", "endpoint census did not finish");
    const runtimeDir = `${root}/run/${profile}`;
    return lines.flatMap((line): RemoteDaemonEndpoint[] => {
      if (line.key !== "endpoint") return [];
      const [endpointName, engine, state, pidText, nonceText, runtime, versionText, ...json] = line.values;
      const match = /^moshi-v(\d+)-([A-Za-z0-9_+-][A-Za-z0-9.+_-]*)$/u.exec(endpointName);
      if (!match || (engine !== "node" && engine !== "rust") || (state !== "live" && state !== "unknown")) {
        throw new RemoteDaemonError("protocol", "invalid endpoint census entry");
      }
      const installId = match[2];
      const pid = Number(pidText) || null;
      const nonce = nonceText === "-" ? null : nonceText;
      let ready: DaemonReadyMessage | null = null;
      if (state === "live") {
        try {
          const parsed = parseReady(json.join(" "));
          if (parsed.pid === pid && parsed.launchNonce === nonce && parsed.daemonVersion === installId
            && parsed.protocolVersion === Number(match[1])) ready = parsed;
        } catch { /* The process may be starting or its ready file is unreadable. */ }
      }
      let bridge: BridgeSpec | null = null;
      if (engine === "rust" && runtime === "moshi-daemon") {
        bridge = { kind: "rust", executable: `${root}/versions/${installId}/moshi-daemon` };
      } else if (engine === "node" && runtime !== "-" && /^[A-Za-z0-9_+-][A-Za-z0-9.+_-]*$/u.test(runtime)) {
        bridge = { kind: "node", nodePath: `${root}/runtimes/${runtime}/bin/node` };
      }
      const appVersion = versionText !== "-" && /^[A-Za-z0-9.+_-]+$/u.test(versionText) ? versionText : undefined;
      return [{ endpointName, installId, appVersion, engine, runtimeDir, versionDir: `${root}/versions/${installId}`, state, pid, nonce, ready, bridge }];
    });
  }

  async isDead(host: HostRecord, profile: string, id: DaemonEndpointId): Promise<boolean> {
    const name = remoteEndpointName({ version: id.buildId, protocolVersion: id.protocol });
    const endpoint = (await this.endpoints(host, profile)).find((entry) => entry.endpointName === name);
    return !endpoint || (endpoint.state === "live" && endpoint.engine === id.engine
      && (endpoint.pid !== id.pid || endpoint.nonce !== id.nonce));
  }

  /** The token of a running daemon of the profile (read on the host; it changes with each start). */
  async readToken(host: HostRecord, profile: string, endpointName: string, expected?: Pick<DaemonReadyMessage, "pid" | "launchNonce">): Promise<string> {
    if (!PROFILE.test(profile)) throw new RemoteDaemonError("bad-profile", `Bad profile name ${profile}`);
    const lines = await this.script(host, TOKEN_SCRIPT, [profile, endpointName, ...(expected ? [String(expected.pid), expected.launchNonce] : [])]);
    const token = first(lines, "token")?.rest.trim();
    if (!token) throw new RemoteDaemonError("protocol", "the host returned no daemon token");
    return token;
  }

  /** Remove what dead daemons of the profile left on the host (daemon-leftovers.ts, remotely). */
  async cleanup(host: HostRecord, profile: string, keepLogDays = 1): Promise<string[]> {
    if (!PROFILE.test(profile)) throw new RemoteDaemonError("bad-profile", `Bad profile name ${profile}`);
    const lines = await this.script(host, CLEANUP_SCRIPT, [profile, String(keepLogDays)]);
    return all(lines, "removed");
  }

  async list(host: HostRecord): Promise<RemoteDaemonListing> {
    const lines = await this.script(host, LIST_SCRIPT, []);
    return {
      installedVersions: all(lines, "installed"),
      runtimes: all(lines, "runtime"),
      daemons: lines
        .filter((line) => line.key === "daemon")
        .map(({ values: [profile, endpointName, pid, state] }) => ({
          profile: profile ?? "",
          endpointName: endpointName ?? "",
          pid: Number(pid) || null,
          alive: state === "alive",
        })),
    };
  }

  /**
   * Remove installed versions other than `keep` (default: this build's) whose daemon no longer
   * runs in any profile, then Node runtimes no remaining version uses.
   */
  async prune(host: HostRecord, keep?: readonly string[]): Promise<{ removedVersions: string[]; removedRuntimes: string[]; keptRunning: string[] }> {
    const probe = await this.probe(host);
    const targets = this.options.artifacts.manifest.targets;
    const target = targetForProbe(probe.os, probe.arch);
    const keepIds = keep ?? (target ? Object.values(targets[target] ?? {}).map((files) => files.installId) : []);
    return this.withLock(host, probe.root, async (token) => {
      const lines = await this.script(host, PRUNE_SCRIPT, [token, ...keepIds], INSTALL_TIMEOUT_MS, probe.root);
      const removed = lines.filter((line) => line.key === "removed");
      return {
        removedVersions: removed.filter((line) => line.values[0] === "version").map((line) => line.values[1] ?? ""),
        removedRuntimes: removed.filter((line) => line.values[0] === "runtime").map((line) => line.values[1] ?? ""),
        keptRunning: lines.filter((line) => line.key === "kept").map((line) => line.values[0] ?? ""),
      };
    });
  }
}
