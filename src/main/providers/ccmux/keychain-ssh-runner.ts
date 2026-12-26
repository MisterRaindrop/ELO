import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { HostRecord } from "../../../shared/contracts";
import { isValidUplinkHostId, type ResourceHandle, type UplinkLease } from "../../../shared/uplink/contracts";
import { waitWithSignal } from "../../wait-with-signal";
import type { SshAskpassService } from "../../hosts/ssh-askpass";
import {
  RemoteCommandError,
  serializeRemoteArgv,
  type RemoteCommandOptions,
  type RemoteCommandResult,
  type RemoteCommandRunner,
  type RemoteProcessSpawner,
  type RemoteStreamOptions,
  type SshRouteOwner,
} from "./ssh-runner";

const defaultCommandTimeoutMs = 12_000;

export type UplinkRouteResolver = (host: HostRecord) => Promise<UplinkLease | undefined>;

export function buildUplinkControlPath(baseDir: string, params: {
  profile: string; username: string; address: string; sshPort: number;
  uplinkHostId: string; bindingRevision: number; generation: number;
}): string {
  const { profile, username, address, sshPort, uplinkHostId, bindingRevision, generation } = params;
  if (!isValidUplinkHostId(uplinkHostId)) throw new RemoteCommandError("Invalid uplinkHostId");
  const identity = JSON.stringify([profile, username, address, sshPort, uplinkHostId, bindingRevision, generation]);
  return join(baseDir, createHash("sha256").update(identity).digest("hex").slice(0, 12));
}

/** Snapshot the daemon's options once. Never fall back to direct SSH on a broken uplink lease. */
export function uplinkForHost(host: HostRecord, lease?: UplinkLease): UplinkLease | undefined {
  if (!lease || lease.route === "direct") return;
  const args = lease.sshPrefixArgs;
  const path = args[5]?.match(/^ControlPath=(.+)$/u)?.[1];
  if (
    lease.route !== "uplink" || lease.localHostId !== host.id || !path || path.includes("%C") ||
    (lease.controlPath && lease.controlPath !== path) ||
    ![0, 2, 4, 6].every((index) => args[index] === "-o") || !/^ProxyCommand=.+$/u.test(args[1]) ||
    args[3] !== "StrictHostKeyChecking=yes" || !/^ConnectTimeout=[1-9]\d*$/u.test(args[7])
  ) {
    throw new RemoteCommandError("Invalid SSH uplink lease");
  }
  return {
    ...lease, controlPath: path, sshPrefixArgs: [...args],
    sshEnvOverrides: { ...lease.sshEnvOverrides, SHELL: "/bin/sh" },
  };
}

interface RouteFeedback {
  routeSignal(lease: UplinkLease): AbortSignal | undefined;
  onDirectMasterEnded(host: HostRecord, reason: "io-failure" | "heartbeat-timeout", lease: UplinkLease): Promise<void>;
}

class SshTransportError extends RemoteCommandError {}
/** Distinct from host edits, binding revocation and shutdown, which must never cause a retry. */
export class DirectRouteLost extends Error {}

// Exit 255 alone can be authentication, host-key refusal or a remote exit status.
// Never treat arbitrary program stderr, caller cancellation or policy errors as a lost master.
function transportFailed(error: { code?: string | number | null; killed?: boolean }, stderr: string): boolean {
  if (error.code === "ABORT_ERR" || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return false;
  if (error.killed || ["ETIMEDOUT", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EPIPE"].includes(String(error.code))) return true;
  if (error.code !== 255 || /permission denied|host key|authentication failed/iu.test(stderr)) return false;
  return /timed out|no route to host|unreachable|connection (?:reset|refused|closed|aborted|to .+ closed)|closed by remote|broken pipe|could not resolve hostname|mux_client_.*(?:failed|error)|control socket connect|master (?:is dead|i\/o|read|write)|input\/output error/iu.test(stderr);
}

interface SshRoute {
  host: HostRecord;
  key: string;
  controlPath?: string;
  uplink?: UplinkLease;
  direct?: UplinkLease;
  signal?: AbortSignal;
}

interface Invocation {
  sshArgs: string[];
  environment: NodeJS.ProcessEnv;
  dispose: () => Promise<void>;
}

interface UnixForward {
  route: SshRoute;
  remotePath: string;
  handle?: Readonly<ResourceHandle>;
}

export interface UploadOptions {
  signal?: AbortSignal;
  /** Bytes sent so far and the file's size, after each chunk. */
  onProgress?: (sent: number, total: number) => void;
  /** Give up when nothing could be sent for this long (default: none, ssh keepalive only). */
  idleTimeoutMs?: number;
  /** Give up after this long in all (default: none). */
  timeoutMs?: number;
}
const transferStderrLimitBytes = 64 * 1024;

const UPLOAD_FILE_SCRIPT = String.raw`
umask 077
if ! cat > "$1"; then
  printf 'MOSHI_UPLOAD_FAILED\n' >&2
  exit 73
fi
`;

const DOWNLOAD_FILE_SCRIPT = String.raw`
if [ ! -f "$1" ] || [ ! -r "$1" ]; then
  printf 'MOSHI_NOT_READABLE\n' >&2
  exit 66
fi
cat "$1"
`;

export class KeychainSshRunner implements RemoteCommandRunner, RemoteProcessSpawner {
  private readonly connectedHosts = new Map<string, SshRoute>();
  private readonly openingHosts = new Map<string, Promise<void>>();
  private readonly closingHosts = new Map<string, Promise<void>>();
  private readonly forwards = new Map<string, UnixForward>();
  private readonly activeTransfers = new Set<ChildProcessWithoutNullStreams>();

  constructor(
    private readonly askpass: Pick<SshAskpassService, "acquireForHost">,
    private readonly sshPath = "/usr/bin/ssh",
    private readonly controlPath?: string,
    private readonly uplinkRouteResolver?: UplinkRouteResolver,
    private readonly feedback?: RouteFeedback,
  ) {}

  async run(
    host: HostRecord,
    argv: readonly string[],
    options: RemoteCommandOptions = {},
  ): Promise<RemoteCommandResult> {
    return this.withFailover(host, options.retryableRead === true, options.signal, async (route, signal) => {
      const invocation = await this.createInvocation(route, argv, undefined, signal);
      const timeoutMs = options.timeoutMs ?? defaultCommandTimeoutMs;
      return this.execute(invocation, { ...options, signal }, route.uplink && !route.controlPath
        ? timeoutMs + coldTimeoutMs(route.uplink) : timeoutMs);
    });
  }

  private async withFailover<T>(host: HostRecord, safe: boolean, signal: AbortSignal | undefined, run: (route: SshRoute, cancel?: AbortSignal) => Promise<T>) {
    signal?.throwIfAborted();
    const route = await waitWithSignal(this.routeForHost(host), signal);
    // A background census may already be stuck on this master when a different
    // channel detects the outage. Release it immediately; never interrupt a mutation.
    const cancel = safe && route.signal ? (signal ? AbortSignal.any([signal, route.signal]) : route.signal) : signal;
    try {
      return await run(route, cancel);
    } catch (error) {
      signal?.throwIfAborted();
      if (!route.direct || !this.feedback) throw error;
      if (route.signal?.aborted) {
        if (!(route.signal.reason instanceof DirectRouteLost)) throw error;
      } else if (error instanceof SshTransportError) this.reportFailure(route, "io-failure");
      else throw error;
      if (!safe) throw error;
      // Re-resolve through all policy/credential guards. A rebind or a second direct
      // decision must never turn this into a retry on a different target.
      const retry = await waitWithSignal(this.routeForHost(route.host), signal);
      if (!retry.uplink || retry.uplink.bindingId !== route.direct.bindingId ||
          retry.uplink.bindingRevision !== route.direct.bindingRevision) throw error;
      return run(retry, signal);
    }
  }

  private reportFailure(route: SshRoute, reason: "io-failure" | "heartbeat-timeout"): void {
    if (!route.direct || route.signal?.aborted) return;
    // Routing changes synchronously. A stuck -O exit must not hold up the new master.
    void this.feedback?.onDirectMasterEnded(route.host, reason, route.direct).catch(() => undefined);
  }

  private owner(route: SshRoute): SshRouteOwner {
    return {
      route: route.uplink ? "uplink" : "direct",
      generation: route.uplink?.generation ?? route.direct?.generation ?? 0,
      signal: route.signal,
      reportStall: () => this.reportFailure(route, "heartbeat-timeout"),
    };
  }

  async routeOwner(host: HostRecord): Promise<SshRouteOwner> {
    return this.owner(await this.routeForHost(host));
  }

  private execute(
    { sshArgs, environment, dispose }: Invocation, options: RemoteCommandOptions, timeoutMs: number,
  ): Promise<RemoteCommandResult> {
    return new Promise<RemoteCommandResult>((resolve, reject) => {
      const child = execFile(
        this.sshPath,
        sshArgs,
        {
          encoding: "utf8",
          timeout: timeoutMs,
          signal: options.signal,
          killSignal: "SIGKILL",
          maxBuffer: 16 * 1024 * 1024,
          env: environment,
        },
        (error, stdout, stderr) => {
          if (error) {
            // A caller's execution limit on arbitrary work is not proof that SSH died.
            const failed = transportFailed(error, stderr) && (!error.killed || options.retryableRead);
            const Failure = failed ? SshTransportError : RemoteCommandError;
            reject(
              new Failure(
                describeSshFailure(error, stderr, timeoutMs),
                typeof error.code === "number" ? error.code : undefined,
              ),
            );
            return;
          }
          resolve({ stdout, stderr, exitCode: 0 });
        },
      );
      child.stdin?.on("error", () => undefined);
      if (options.stdin !== undefined) child.stdin?.end(options.stdin);
    }).finally(dispose);
  }

  /** A long-lived remote process (an Agent's stdio protocol); killed with the other streams on quit. */
  async spawnStream(
    host: HostRecord,
    argv: readonly string[],
    options?: RemoteStreamOptions,
  ): Promise<ChildProcessWithoutNullStreams> {
    options?.signal?.throwIfAborted();
    const route = await waitWithSignal(this.routeForHost(host), options?.signal);
    options?.onRoute?.(this.owner(route));
    const invocation = await this.createInvocation(route, argv, options?.extraSshArgs, options?.signal);
    try {
      const child = spawn(this.sshPath, invocation.sshArgs, { env: invocation.environment, stdio: ["pipe", "pipe", "pipe"] });
      this.activeTransfers.add(child);
      if (route.direct && this.feedback) {
        let tail = "";
        child.stderr.on("data", (chunk: Buffer) => { tail = (tail + chunk.toString()).slice(-4096); });
        child.once("close", (code) => {
          if (transportFailed({ code }, tail)) this.reportFailure(route, "io-failure");
        });
      }
      const finish = () => {
        if (this.activeTransfers.delete(child)) void invocation.dispose().catch(() => undefined);
      };
      child.once("error", finish);
      child.once("exit", finish);
      child.once("close", finish);
      return child;
    } catch (error) {
      await invocation.dispose();
      throw error;
    }
  }

  async uploadFile(host: HostRecord, localPath: string, remotePath: string, options: UploadOptions = {}): Promise<void> {
    validateTransferPath(localPath, "local upload path");
    validateTransferPath(remotePath, "remote upload path");
    options.signal?.throwIfAborted();
    const route = await waitWithSignal(this.routeForHost(host), options.signal);
    const invocation = await this.createInvocation(route, [
      "sh",
      "-c",
      UPLOAD_FILE_SCRIPT,
      "moshi-hub-upload",
      remotePath,
    ], undefined, options.signal);
    await this.streamTransfer(route, invocation, "upload", localPath, options).finally(invocation.dispose);
  }

  async downloadFile(host: HostRecord, remotePath: string, localPath: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    validateTransferPath(remotePath, "remote download path");
    validateTransferPath(localPath, "local download path");
    options.signal?.throwIfAborted();
    const route = await waitWithSignal(this.routeForHost(host), options.signal);
    const invocation = await this.createInvocation(route, [
      "sh",
      "-c",
      DOWNLOAD_FILE_SCRIPT,
      "moshi-hub-download",
      remotePath,
    ], undefined, options.signal);
    await this.streamTransfer(route, invocation, "download", localPath, options).finally(invocation.dispose);
  }

  private async routeForHost(host: HostRecord): Promise<SshRoute> {
    validateHost(host);
    const target = { ...host };
    const lease = await this.uplinkRouteResolver?.(target);
    const signal = lease && this.feedback?.routeSignal(lease);
    signal?.throwIfAborted();
    const uplink = uplinkForHost(target, lease);
    if (!uplink) return { ...this.directRoute(target), direct: lease, signal };
    const controlPath = uplink.controlPath === "none" ? undefined : uplink.controlPath;
    if (controlPath && controlPath === this.controlPath) {
      throw new RemoteCommandError("Uplink must use a dedicated SSH control path");
    }
    const key = JSON.stringify([sshTargetKey(target), uplink.bindingId, uplink.bindingRevision, uplink.generation, controlPath]);
    return { host: target, key, controlPath, uplink, signal };
  }

  private directRoute(host: HostRecord): SshRoute {
    return { host, key: sshTargetKey(host), controlPath: this.controlPath };
  }

  private async createInvocation(
    route: SshRoute,
    argv: readonly string[],
    extraSshArgs?: readonly string[],
    signal?: AbortSignal,
  ): Promise<Invocation> {
    if (argv.length === 0 || argv.some((part) => part.includes("\0"))) {
      throw new RemoteCommandError("Remote command arguments are invalid");
    }
    if (extraSshArgs?.some((part) => part.includes("\0"))) {
      throw new RemoteCommandError("Extra SSH arguments are invalid");
    }

    await this.prepareMaster(route, signal);
    const invocation = await this.invocation(route, argv, extraSshArgs);
    if (signal?.aborted || route.signal?.aborted) {
      await invocation.dispose();
      signal?.throwIfAborted();
      route.signal?.throwIfAborted();
    }
    return invocation;
  }

  private async prepareMaster(route: SshRoute, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    route.signal?.throwIfAborted();
    if (!route.controlPath) return;
    await mkdir(dirname(route.controlPath), { recursive: true, mode: 0o700 });
    await waitWithSignal(this.closingHosts.get(route.key) ?? Promise.resolve(), signal);
    route.signal?.throwIfAborted();
    if (route.uplink) {
      for (const master of this.connectedHosts.values()) {
        if (master.controlPath === route.controlPath && master.key !== route.key) {
          throw new RemoteCommandError("Uplink control path belongs to a different SSH target or generation");
        }
      }
    }
    this.connectedHosts.set(route.key, route);
    if (route.uplink) {
      await this.ensureUplinkMaster(route, signal);
      if (this.closingHosts.has(route.key) || !this.connectedHosts.has(route.key)) {
        throw new RemoteCommandError("SSH master closed while connecting");
      }
    }
  }

  // A five-second capability probe gets its own timer after the cold handshake.
  // Concurrent requests for this generation share only the side-effect-free warmup.
  private async ensureUplinkMaster(route: SshRoute, signal?: AbortSignal): Promise<void> {
    if (!route.controlPath || !route.uplink) return;
    signal?.throwIfAborted();
    let pending = this.openingHosts.get(route.key);
    if (!pending) {
      const lease = route.uplink;
      const path = route.controlPath;
      pending = (async () => {
        const socket = await stat(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (socket?.isSocket()) return;
        const invocation = await this.invocation(route, ["true"]);
        await this.execute(invocation, { stdin: "" }, coldTimeoutMs(lease));
      })().finally(() => this.openingHosts.delete(route.key));
      this.openingHosts.set(route.key, pending);
    }
    await waitWithSignal(pending, signal);
    signal?.throwIfAborted();
  }

  private async invocation(
    { host, controlPath, uplink }: SshRoute, argv: readonly string[], extraSshArgs?: readonly string[],
  ): Promise<Invocation> {
    const remoteCommand = serializeRemoteArgv(argv);
    // Agent authentication never has a Keychain credential or listener.
    const { env, dispose } = host.authKind === "ssh-agent"
      ? { env: {}, dispose: async () => {} }
      : await this.askpass.acquireForHost(host);
    const usesAskpass = Object.keys(env).length > 0;
    const sshArgs = [
      ...(uplink?.sshPrefixArgs ?? []),
      ...(extraSshArgs ?? []),
      "-T",
      "-o",
      usesAskpass ? "BatchMode=no" : "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "ConnectionAttempts=1",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      "NumberOfPasswordPrompts=1",
      // Transfers have no overall timeout, so a dropped network must be noticed by ssh
      // itself (about 60s). Every invocation carries it because whichever one opens the
      // shared ControlMaster decides the keepalive for the transfers multiplexed over it.
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=4",
      ...(uplink ? ["-o", "Compression=yes"] : []),
      ...(controlPath
        ? [
            "-o",
            "ControlMaster=auto",
            "-o",
            "ControlPersist=300",
            ...(uplink ? [] : ["-o", `ControlPath=${controlPath}`]),
          ]
        : []),
      "-p",
      String(host.sshPort),
    ];
    if (host.privateKeyPath) sshArgs.push("-i", host.privateKeyPath);
    sshArgs.push("--", `${host.username}@${host.address}`, remoteCommand);
    return { sshArgs, environment: { ...process.env, ...env, ...uplink?.sshEnvOverrides }, dispose };
  }

  async closeAll(): Promise<void> {
    for (const child of this.activeTransfers) child.kill("SIGKILL");
    await Promise.all([...this.connectedHosts.values()].map((route) => this.closeMaster(route)));
  }

  private async streamTransfer(
    route: SshRoute,
    invocation: Invocation,
    direction: "upload" | "download",
    localPath: string,
    upload: UploadOptions = {},
  ): Promise<void> {
    const { signal } = upload;
    signal?.throwIfAborted();
    const child = spawn(this.sshPath, invocation.sshArgs, {
      env: invocation.environment,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.activeTransfers.add(child);
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < transferStderrLimitBytes) {
        stderr += chunk.slice(0, transferStderrLimitBytes - stderr.length);
      }
    });

    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => {
        if (!signal?.aborted && transportFailed({ code }, stderr)) this.reportFailure(route, "io-failure");
        resolve(code);
      });
    });
    // stdin may have drained while the peer is still writing its temporary file.
    // Abort the child as well as the pipeline and wait for it before returning.
    const abort = () => { if (child.exitCode === null) child.kill("SIGKILL"); };
    signal?.addEventListener("abort", abort, { once: true });
    let timedOut: string | undefined;
    const giveUp = (reason: string): void => {
      timedOut ??= reason;
      if (child.exitCode === null) child.kill("SIGKILL");
    };
    const overall = upload.timeoutMs ? setTimeout(() => giveUp(`Upload did not finish within ${Math.ceil(upload.timeoutMs! / 1_000)} seconds`), upload.timeoutMs) : undefined;
    let idle: ReturnType<typeof setTimeout> | undefined;
    const armIdle = (): void => {
      if (!upload.idleTimeoutMs) return;
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => giveUp(`Upload stalled for ${Math.ceil(upload.idleTimeoutMs! / 1_000)} seconds`), upload.idleTimeoutMs);
    };
    try {
      let streamed: Promise<void>;
      if (direction === "upload") {
        const total = upload.onProgress ? (await stat(localPath)).size : 0;
        let sent = 0;
        armIdle();
        const meter = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            sent += chunk.length;
            armIdle();
            upload.onProgress?.(sent, total);
            done(null, chunk);
          },
        });
        streamed = pipeline(createReadStream(localPath), meter, child.stdin, { signal });
      } else {
        streamed = pipeline(child.stdout, createWriteStream(localPath, { flags: "wx", mode: 0o600 }), { signal });
      }
      if (direction === "upload") child.stdout.resume();
      const [exitCode] = await Promise.all([exited, streamed]);
      signal?.throwIfAborted();
      if (exitCode !== 0) {
        if (stderr.includes("MOSHI_NOT_READABLE")) {
          throw new RemoteCommandError("Remote file does not exist or is not readable", exitCode ?? undefined);
        }
        if (stderr.includes("MOSHI_UPLOAD_FAILED")) {
          throw new RemoteCommandError("Remote upload could not be written", exitCode ?? undefined);
        }
        throw new RemoteCommandError(
          describeSshFailure({ code: exitCode }, stderr, defaultCommandTimeoutMs),
          exitCode ?? undefined,
        );
      }
    } catch (error) {
      if (child.exitCode === null) child.kill("SIGKILL");
      if (signal?.aborted) {
        await exited.catch(() => undefined);
        throw signal.reason;
      }
      if (timedOut) throw new RemoteCommandError(timedOut);
      if (error instanceof RemoteCommandError) throw error;
      throw new RemoteCommandError(
        direction === "upload" ? "Unable to read the local upload file" : "Unable to write the downloaded file",
      );
    } finally {
      signal?.removeEventListener("abort", abort);
      if (overall) clearTimeout(overall);
      if (idle) clearTimeout(idle);
      this.activeTransfers.delete(child);
    }
  }

  /**
   * Forward a local unix socket to one on the host through the shared ControlMaster
   * (`ssh -O forward -L local:remote`), starting the master first if needed. A stale socket file
   * at localPath is removed first. The forward lives as long as the master: closeHost() or a
   * dropped network ends it, and the caller forwards again.
   */
  async forwardUnixSocket(host: HostRecord, localPath: string, remotePath: string): Promise<void> {
    await this.acquireUnixForward(host, localPath, remotePath);
  }

  /** Callers that can retain a handle may safely cancel even after the socket name is reused. */
  async acquireUnixForward(host: HostRecord, localPath: string, remotePath: string, options?: Pick<RemoteStreamOptions, "signal" | "onRoute">): Promise<Readonly<ResourceHandle> | undefined> {
    return this.withFailover(host, true, options?.signal, async (route, signal) => {
      const handle = await this.establishForward(route, localPath, remotePath, signal);
      options?.onRoute?.(this.owner(route));
      return handle;
    });
  }

  private async establishForward(route: SshRoute, localPath: string, remotePath: string, signal?: AbortSignal) {
    if (!route.controlPath) throw new RemoteCommandError("Socket forwarding needs a shared SSH connection");
    validateTransferPath(localPath, "local socket path");
    validateTransferPath(remotePath, "remote socket path");
    if (localPath.includes(":") || remotePath.includes(":")) throw new RemoteCommandError("Socket paths must not contain ':'");
    await this.prepareMaster(route, signal);
    if (!route.uplink) await this.execute(await this.invocation(route, ["true"]), { signal, retryableRead: true }, defaultCommandTimeoutMs);
    signal?.throwIfAborted();
    route.signal?.throwIfAborted();
    const lease = route.uplink ?? route.direct;
    const handle = lease && Object.freeze({
      bindingId: lease.bindingId, bindingRevision: lease.bindingRevision,
      leaseId: lease.leaseId, resourceId: randomUUID(),
    });
    // Reserve the name before unlinking. An older cancellation can finish during -O forward.
    const forward = { route, remotePath, handle };
    this.forwards.set(localPath, forward);
    try {
      await unlink(localPath).catch(() => undefined);
      await this.control(route, ["-O", "forward", "-L", `${localPath}:${remotePath}`], false, signal);
      return handle;
    } catch (error) {
      if (this.forwards.get(localPath) === forward) this.forwards.delete(localPath);
      throw error;
    }
  }

  /** Cancellation must use the original master's lease, even after a route change. */
  async cancelUnixForward(host: HostRecord, localPath: string, remotePath: string, handle?: ResourceHandle): Promise<void> {
    const forward = this.forwards.get(localPath);
    if (handle && (forward?.handle?.resourceId !== handle.resourceId || !matchesLease(forward.route, handle))) return;
    if (forward && (forward.remotePath !== remotePath || forward.route.host.id !== host.id ||
        sshTargetKey(forward.route.host) !== sshTargetKey(host))) return;
    const route = forward?.route ?? await this.routeForHost(host);
    if (!route.controlPath || this.forwards.get(localPath) !== forward) return;
    // A dying master is already losing all forwards. Do not queue another
    // control request behind -O exit before opening the replacement tunnel.
    if (!this.closingHosts.has(route.key)) {
      await this.control(route, ["-O", "cancel", "-L", `${localPath}:${remotePath}`]).catch(() => undefined);
    }
    if (this.forwards.get(localPath) !== forward) return;
    this.forwards.delete(localPath);
    await unlink(localPath).catch(() => undefined);
  }

  private async control({ host, uplink, controlPath }: SshRoute, args: string[], exit = false, signal?: AbortSignal): Promise<void> {
    validateHost(host);
    const sshArgs = [
      ...(uplink?.sshPrefixArgs ?? []), ...args,
      ...(uplink ? [] : ["-o", `ControlPath=${controlPath}`]),
      "-p", String(host.sshPort), "--", `${host.username}@${host.address}`,
    ];
    await new Promise<void>((resolve, reject) => {
      execFile(this.sshPath, sshArgs, {
        signal, timeout: exit || args[1] === "cancel" ? 3_000 : uplink ? 30_000 : 10_000, killSignal: "SIGKILL", maxBuffer: exit ? 8_192 : 64 * 1024,
        ...(uplink && { env: { ...process.env, ...uplink.sshEnvOverrides } }),
      }, (error, _stdout, stderr) => {
        if (error && !exit) {
          const Failure = transportFailed(error, String(stderr)) ? SshTransportError : RemoteCommandError;
          reject(new Failure(`SSH control request failed: ${String(stderr).trim().slice(0, 300) || error.message}`));
        } else resolve();
      });
    });
  }

  async closeHost(host: HostRecord, handle?: ResourceHandle): Promise<void> {
    const routes = [...this.connectedHosts.values()].filter((route) =>
      route.host.id === host.id && sshTargetKey(route.host) === sshTargetKey(host) &&
      (!handle || matchesLease(route, handle)));
    if (!handle && !routes.length) routes.push(await this.routeForHost(host));
    await Promise.all(routes.map((route) => this.closeMaster(route)));
  }

  /** Only for an explicitly failed or drained direct master. Routing never triggers this. */
  async closeDirectMaster(host: HostRecord): Promise<void> {
    await this.closeMaster(this.directRoute(host));
  }

  private async closeMaster(route: SshRoute): Promise<void> {
    if (!route.controlPath) return;
    const key = route.key;
    const pending = this.closingHosts.get(key);
    if (pending) return pending;
    const opening = this.openingHosts.get(key);
    const closing = opening
      ? opening.then(() => this.control(route, ["-O", "exit"], true), () => undefined)
      : this.control(route, ["-O", "exit"], true);
    this.closingHosts.set(key, closing);
    try { await closing; }
    finally {
      this.closingHosts.delete(key);
      this.connectedHosts.delete(key);
      for (const [local, forward] of this.forwards) {
        if (forward.route.key === key) this.forwards.delete(local);
      }
    }
  }
}

function matchesLease(route: SshRoute, handle: ResourceHandle): boolean {
  const lease = route.uplink ?? route.direct;
  return !!lease && lease.bindingId === handle.bindingId && lease.bindingRevision === handle.bindingRevision &&
    lease.leaseId === handle.leaseId;
}

function coldTimeoutMs(lease: UplinkLease): number {
  // Bound the subprocess by the remaining lease deadline as well as ConnectTimeout.
  const connectMs = Number(lease.sshPrefixArgs[7].slice("ConnectTimeout=".length)) * 1_000;
  const deadline = lease.connectDeadlineMs;
  const remaining = deadline === undefined ? connectMs : deadline > 45_000 ? deadline - Date.now() : deadline;
  return Math.max(1, Math.min(45_000, connectMs, remaining));
}

function sshTargetKey(host: HostRecord): string {
  return `${host.username}@${host.address.toLowerCase()}:${host.sshPort}`;
}

function describeSshFailure(
  error: { killed?: boolean; code?: string | number | null },
  stderr: string,
  timeoutMs: number,
): string {
  if (error.killed || error.code === "ETIMEDOUT") {
    return `SSH command timed out after ${Math.ceil(timeoutMs / 1_000)} seconds`;
  }
  const normalized = stderr.toLowerCase();
  if (normalized.includes("permission denied")) return "SSH authentication failed";
  if (normalized.includes("host key verification failed")) return "SSH host key verification failed";
  if (normalized.includes("connection refused")) return "SSH connection was refused";
  if (normalized.includes("no route to host")) return "SSH host is unreachable";
  if (normalized.includes("could not resolve hostname")) return "SSH hostname could not be resolved";
  if (normalized.includes("tmux") && normalized.includes("not found")) {
    return "tmux is not installed or is not available on the remote PATH";
  }
  if (normalized.includes("ccmux") && normalized.includes("not found")) {
    return "ccmux is not installed or is not available on the remote PATH";
  }
  return "The remote SSH command failed";
}

function validateHost(host: HostRecord): void {
  if (!/^[A-Za-z0-9._-]+$/.test(host.username)) {
    throw new RemoteCommandError("SSH username contains unsupported characters");
  }
  if (!/^[A-Za-z0-9._:%[\]-]+$/.test(host.address)) {
    throw new RemoteCommandError("SSH address contains unsupported characters");
  }
  if (!Number.isInteger(host.sshPort) || host.sshPort < 1 || host.sshPort > 65_535) {
    throw new RemoteCommandError("SSH port is invalid");
  }
}

function validateTransferPath(value: string, label: string): void {
  if (!value || value.length > 4_096 || /[\0\r\n]/u.test(value)) {
    throw new RemoteCommandError(`Invalid ${label}`);
  }
}
