import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { HostRecord } from "../../shared/contracts";
import {
  isSyntheticUplinkAddress, isValidUplinkHostId, type HostBinding, type HostUplinkRuntimeState, type PendingUplinkOp,
  type UplinkAttachDirectAddressInput, type UplinkCapabilityReport, type UplinkLease, type UplinkOnboardingOperation,
  type UplinkOnboardingStage, type UplinkServicePersistence, type UplinkSpaceConfig,
} from "../../shared/uplink/contracts";
import { compareSemver, normalizeReleaseVersion } from "../agent-cli-update/agent-cli-update-registry";
import { buildUplinkControlPath, DirectRouteLost } from "../providers/ccmux/keychain-ssh-runner";
import { targetSignature } from "./host-binding";
import { wireId, type HostUplinkStore, type StoredHostBinding } from "./host-uplink-store";
import { isDirectAddress, syntheticAddress, writeVerifiedKnownHosts } from "./known-hosts-writer";

const recoveryDelays = [60_000, 120_000, 300_000];
const directCacheMs = 12_000;
const confirmDirectMs = 5_000;
const stages = [
  "preflight", "staged", "identity-persisted", "registered", "authorized",
  "service-started", "control-online", "ssh-verified", "committed",
] as const satisfies readonly UplinkOnboardingStage[];
type Stage = typeof stages[number];
type CredentialState = NonNullable<HostUplinkRuntimeState["credentialState"]>;
type Relay = Pick<UplinkSpaceConfig, "spaceId" | "relayUrl">;
type Identity = Pick<HostBinding, "noisePubKey" | "uplinkHostId" | "sshLoopbackPort">;
type LeaseIdentity = Pick<UplinkLease, "profile" | "localHostId" | "bindingId" | "bindingRevision" | "generation" | "leaseId">;

export interface UplinkInspection extends Partial<Identity>, Partial<Relay> {
  version?: string;
  rosterVersion?: number;
  fingerprintConfirmed: boolean;
  homeFreeKiB: number;
  homeExecutable: boolean;
  caAvailable: boolean;
  proxyEnv: string[];
  persistence: UplinkServicePersistence;
  running: boolean;
}

interface Artifact {
  path: string;
  version: string;
  sha256: string;
  bytes: number;
}

interface Enrollment {
  host: HostRecord;
  operationId: string;
  space: UplinkSpaceConfig;
  inspection: UplinkInspection;
}

type Verification = Pick<Enrollment, "host" | "operationId" | "space"> & { binding?: HostBinding };

const capabilityChecks = {
  remoteExec: "Remote command unavailable (check ForceCommand)",
  interactiveTerminal: "Interactive terminal unavailable",
  daemonSocketForward: "Daemon socket forwarding unavailable (check AllowStreamLocalForwarding or bridge)",
  previewForward: "Preview forwarding unavailable (check AllowTcpForwarding)",
  autopilotReverseForward: "Autopilot reverse forwarding unavailable",
};
type Capability = keyof typeof capabilityChecks;

/** Bind the SSH adapter to the fingerprint-confirmed direct channel for installation.
 * Mutations use the remote instance lock. Registration secrets travel on stdin only. */
export interface UplinkOnboarding {
  inspect(host: HostRecord, space: UplinkSpaceConfig): Promise<UplinkInspection>;
  resolveArtifact(context: Enrollment): Promise<Artifact>;
  stageAtomic(context: Enrollment, artifact: Artifact): Promise<{ sha256: string }>;
  persistIdentity(context: Enrollment): Promise<{ noisePubKey: string }>;
  issueJoinToken(space: UplinkSpaceConfig, operationId: string): Promise<string>;
  issueUpJoinToken(space: UplinkSpaceConfig): Promise<{ joinToken: string; spaceId: string; expiresAt: number }>;
  register(context: Enrollment, stdin: { joinToken: string; noisePubKey: string; clientPub: string }): Promise<Identity>;
  clientPublicKey(space: UplinkSpaceConfig): Promise<string>;
  authorize(context: Enrollment, identity: Identity, clientPub: string): Promise<void>;
  /** Install the service with systemd or launchd (or fall back to nohup) and wait for readiness. */
  startService(context: Enrollment, identity: Identity): Promise<UplinkServicePersistence>;
  waitForActive(context: Verification, identity: Identity, signal: AbortSignal): Promise<void>;
  /** Open a real cold SSH session pinned to this provisional identity, never the direct runner.
   * The verified binding is not visible to ordinary daemon lease requests until commit. */
  openVerification(context: Verification, identity: Identity, deadlineMs: number, signal: AbortSignal): Promise<{
    sshLogin: boolean;
    /** A policy restriction returns false. Transport loss throws and resumes at the checkpoint. */
    probe(capability: Capability, signal: AbortSignal): Promise<boolean>;
    /** Resolve up's service mode over the same verified SSH master. */
    probePersistence?(signal: AbortSignal): Promise<UplinkServicePersistence>;
    close(): Promise<void>;
  }>;
}

interface HelperHealth {
  healthy: boolean;
  profile: string;
  helperEpoch: number;
  proxyRefreshRequired?: boolean;
  lastError?: string;
}

export interface UplinkHelper {
  health(signal: AbortSignal): Promise<HelperHealth>;
  restart(signal: AbortSignal): Promise<void>;
  resolveLease(binding: HostBinding, remainingMs: number, signal: AbortSignal): Promise<LeaseIdentity>;
  setProxyConfig(config: { proxyCandidates: string[]; bypassSystemProxy: boolean }, signal: AbortSignal): Promise<void>;
}

type ProbeRunner = (args: string[], signal: AbortSignal) => Promise<{
  exitCode: number; stdout?: string; stderr?: string;
}>;

export interface UplinkOrchestratorOptions {
  store: HostUplinkStore;
  profile: string;
  helper: UplinkHelper;
  resolvePaths(): { binaryPath: string; socketPath: string; controlDir: string };
  resolveProxy(relayUrl: string): Promise<string | string[]>;
  closeDirectMaster(host: HostRecord): Promise<void>;
  runProbe?: ProbeRunner;
  onboarding?: UplinkOnboarding;
  directAddress?: {
    getHost(id: string): Promise<HostRecord | undefined>;
    saveHost(host: HostRecord): Promise<HostRecord>;
    isLocalHost(host: HostRecord): boolean;
    hostKeys(binding: StoredHostBinding): Promise<string[]>;
    invalidateHost(id: string, oldRevision: number): void;
    closeHost?(host: HostRecord): Promise<void>;
    hostsChanged(): Promise<void>;
    sshPath?: string;
    knownHostsPath?: string;
  };
  /** Only the idempotent C4 operations identified by opId are eligible for retry. */
  executePendingOp?(op: PendingUplinkOp): Promise<void>;
  reconcilePendingOp?(op: PendingUplinkOp): Promise<"completed" | "not-started" | "unknown">;
  coldTimeoutMs?: number;
  healthIntervalMs?: number;
  healthTimeoutMs?: number;
  now?: () => number;
}

export interface UplinkEnableResult {
  operationId: string;
  binding: HostBinding;
  capabilities: UplinkCapabilityReport;
}

function errorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) return String(error.code);
  return error instanceof Error ? error.message : String(error);
}

export function credentialState(error: unknown): CredentialState | undefined {
  switch (errorCode(error)) {
    case "CredentialLocked": case "-25308": case "-25291": return "locked";
    case "CredentialMissing": case "-25300": return "missing";
    case "InteractionRequired": return "interaction-required";
  }
}

function sameSpace(a: Relay, b: Relay): boolean {
  return a.relayUrl.replace(/\/+$/u, "") === b.relayUrl.replace(/\/+$/u, "") && a.spaceId === b.spaceId;
}

function remaining(deadline: number, now: () => number): number {
  const ms = Math.floor(deadline - now());
  if (ms <= 0) throw new Error("Uplink connection deadline expired");
  return ms;
}

/** Bound even an unresponsive RPC implementation. Pass cancellation down to the child as well. */
async function bounded<T>(ms: number, task: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([controller.signal, parent]) : controller.signal;
  signal.throwIfAborted();
  const timer = setTimeout(() => controller.abort(new Error("Uplink timeout")), ms);
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([cancelled, task(signal)]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

// The two TerminalManagers (desktop and phone) and cold verification share the same host budget.
const cold = new Map<string, { active: number; queue: Set<() => void> }>();
async function acquireCold(hostId: string, signal: AbortSignal): Promise<() => void> {
  signal.throwIfAborted();
  const pool = cold.get(hostId) ?? { active: 0, queue: new Set<() => void>() };
  cold.set(hostId, pool);
  if (pool.active < 4) pool.active++;
  else await new Promise<void>((resolve, reject) => {
    const cancel = () => { pool.queue.delete(grant); reject(signal.reason); };
    const grant = () => {
      pool.queue.delete(grant);
      signal.removeEventListener("abort", cancel);
      resolve();
    };
    pool.queue.add(grant);
    signal.addEventListener("abort", cancel, { once: true });
  });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = pool.queue.values().next().value;
    if (next) next();
    else if (--pool.active === 0) cold.delete(hostId);
  };
}

async function withColdSlot<T>(hostId: string, signal: AbortSignal, connect: () => Promise<T>): Promise<T> {
  const release = await acquireCold(hostId, signal);
  // An adapter that never settles after cancellation must not starve the next epoch.
  signal.addEventListener("abort", release, { once: true });
  try {
    signal.throwIfAborted();
    return await connect();
  } finally {
    signal.removeEventListener("abort", release);
    release();
  }
}

function freezeLease(lease: UplinkLease): UplinkLease {
  Object.freeze(lease.sshPrefixArgs);
  Object.freeze(lease.sshEnvOverrides);
  return Object.freeze(lease);
}

const issuedLeases = new WeakMap<UplinkLease, { signal: AbortSignal; now: () => number }>();

/** Hold the permit past spawn until the first screen, exit or the cold deadline.
 * Reprice the prefix after waiting for credentials and the per-host queue. */
export async function reserveTerminalConnection(lease: UplinkLease, cancel: AbortSignal) {
  const issued = issuedLeases.get(lease);
  const signal = issued ? AbortSignal.any([issued.signal, cancel]) : cancel;
  const now = issued?.now ?? Date.now;
  const budget = lease.connectDeadlineMs ?? 30_000;
  const deadline = !issued && budget <= 45_000 ? now() + budget : budget;
  const wait = remaining(deadline, now);
  const releaseSlot = await acquireCold(lease.localHostId, AbortSignal.any([signal, AbortSignal.timeout(wait)]));
  try {
    signal.throwIfAborted();
    const ms = remaining(deadline, now);
    const args = [...lease.sshPrefixArgs];
    if (issued) {
      args[1] = args[1].replace(/--deadline-ms \d+$/u, `--deadline-ms ${ms}`);
      args[7] = `ConnectTimeout=${Math.ceil(ms / 1000)}`;
    }
    const timer = setTimeout(releaseSlot, ms);
    timer.unref();
    return {
      lease: issued ? freezeLease({ ...lease, sshPrefixArgs: args }) : lease,
      release: () => { clearTimeout(timer); releaseSlot(); },
    };
  } catch (error) {
    releaseSlot();
    throw error;
  }
}

const runSshProbe: ProbeRunner = (args, signal) => new Promise((resolve, reject) => {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", SSH_ASKPASS_REQUIRE: "never" };
  for (const key of ["SSH_AUTH_SOCK", "SSH_ASKPASS", "MOSHI_EPHEMERAL_ASKPASS_SOCK"]) delete env[key];
  const child = execFile("ssh", args, { signal, env, encoding: "utf8" }, (error, stdout, stderr) => {
    if (error && typeof error.code !== "number") reject(error);
    else resolve({ exitCode: Number(error?.code ?? 0), stdout, stderr });
  });
  child.stdin?.end();
});

async function probeDirect(host: HostRecord, run: ProbeRunner, signal: AbortSignal): Promise<"ready" | "unreachable" | "interactive-jump"> {
  const dest = ["-p", String(host.sshPort), "-l", host.username, "--", host.address];
  const args = [
    "-n", "-T", "-o", "BatchMode=yes", "-o", "ControlMaster=no", "-o", "ControlPath=none",
    "-o", "PreferredAuthentications=none", "-o", "StrictHostKeyChecking=yes", "-o", "IdentityAgent=none",
    "-o", "ConnectionAttempts=1", "-o", "ClearAllForwardings=yes",
  ];
  try {
    const config = await bounded(1_000, (s) => run(["-G", ...args, ...dest], s), signal);
    if (config.exitCode !== 0) return "unreachable";
    const jump = /^proxyjump\s+(?!none\s*$)\S+/imu.test(config.stdout ?? "");
    const timeout = jump ? 5 : 3;
    const result = await withColdSlot(host.id, signal, () => bounded(timeout * 1000, (s) =>
      run([...args, "-o", `ConnectTimeout=${timeout}`, ...dest, "true"], s), signal));
    const stderr = result.stderr?.trim() ?? "";
    if (result.exitCode === 0) return "ready";
    if (/permission denied/iu.test(stderr)) {
      // A jump host can fail authentication before the destination has even sent a banner.
      const hostname = config.stdout?.match(/^hostname\s+(\S+)/imu)?.[1] ?? host.address;
      const last = stderr.split(/\r?\n/u).at(-1) ?? "";
      const targetDenied = last.startsWith(`${host.username}@${hostname}: Permission denied`);
      if (jump && !targetDenied) return "interactive-jump";
      if (targetDenied || /^Permission denied(?:\s*\([^)]+\))?\.?$/iu.test(last)) return "ready";
    }
    return "unreachable";
  } catch {
    signal.throwIfAborted();
    return "unreachable";
  }
}

function quoteProxy(value: string): string {
  if (!value || /[\0\r\n]/u.test(value)) throw new Error("Invalid proxy argument");
  // OpenSSH expands percent tokens before invoking /bin/sh.
  return "'" + value.replaceAll("%", "%%").replaceAll("'", "'\"'\"'") + "'";
}

interface RouteSlot {
  target: string;
  state: HostUplinkRuntimeState;
  controller: AbortController;
  revision?: number;
  binding?: HostBinding;
  directUntil?: number;
  recovery?: { next?: number; failures: number; successes: number; probing?: boolean };
  transport?: { route: UplinkLease["route"]; controller: AbortController };
  selection?: Promise<{ binding?: HostBinding; direct: boolean }>;
}

function initialState(localHostId: string): HostUplinkRuntimeState {
  return {
    localHostId, routeStatus: "offline", activeRoute: "none", routePolicy: "ssh-only",
    relayHostOnline: false, bindingValid: false,
  };
}

function checkIdentity(op: UplinkOnboardingOperation, identity: Partial<Identity>): void {
  if ((op.noisePubKey && op.noisePubKey !== identity.noisePubKey) ||
      (op.uplinkHostId && op.uplinkHostId !== identity.uplinkHostId)) {
    throw new Error("Uplink identity changed during onboarding");
  }
}

function verifiedIdentity(op: UplinkOnboardingOperation, remote: Partial<Identity>): Identity {
  checkIdentity(op, remote);
  const { uplinkHostId, noisePubKey, sshLoopbackPort } = remote;
  if (!uplinkHostId || !isValidUplinkHostId(uplinkHostId) || !noisePubKey || !sshLoopbackPort ||
      !Number.isInteger(sshLoopbackPort) || sshLoopbackPort < 1 || sshLoopbackPort > 65535) {
    throw new Error("Invalid remote Uplink identity");
  }
  return { uplinkHostId, noisePubKey, sshLoopbackPort };
}

export function withServicePersistence(
  report: Omit<UplinkCapabilityReport, "persistence">, persistence: UplinkServicePersistence,
): UplinkCapabilityReport {
  const warnings = report.warnings.filter((warning) => !warning.startsWith("Service persistence: "));
  if (persistence !== "systemd-linger" && persistence !== "launchd") {
    warnings.push(`Service persistence: ${persistence}`);
  }
  return { ...report, persistence, warnings };
}

async function verifyCapabilities(
  ssh: UplinkOnboarding, context: Verification, identity: Identity, persistence: UplinkServicePersistence | undefined,
  deadline: number, now: () => number, signal: AbortSignal,
  onLogin?: () => Promise<void>,
): Promise<UplinkCapabilityReport> {
  const connection = await bounded(remaining(deadline, now), (s) => withColdSlot(context.host.id, s, async () => {
    const session = await ssh.openVerification(context, identity, deadline, s);
    if (s.aborted) {
      await session.close();
      s.throwIfAborted();
    }
    return session;
  }), signal);
  try {
    const report: Omit<UplinkCapabilityReport, "persistence"> = {
      controlOnline: true, sshLogin: connection.sshLogin, remoteExec: false, interactiveTerminal: false,
      daemonSocketForward: false, previewForward: false, autopilotReverseForward: false,
      warnings: [], checkedAt: new Date(now()).toISOString(),
    };
    if (!report.sshLogin) report.warnings.push("SSH login denied");
    else {
      await onLogin?.();
      for (const key of Object.keys(capabilityChecks) as Capability[]) {
        // These are hot commands. A long but successful handshake does not consume their budgets.
        report[key] = await bounded(12_000, (s) => connection.probe(key, s), signal);
        if (!report[key]) report.warnings.push(capabilityChecks[key]);
      }
    }
    if (persistence === undefined && report.remoteExec && connection.probePersistence) {
      persistence = await bounded(12_000, connection.probePersistence.bind(connection), signal);
    }
    return withServicePersistence(report, persistence ?? "unknown");
  } finally {
    await connection.close();
  }
}

export class UplinkOrchestrator {
  private readonly now: () => number;
  private readonly budget: number;
  private readonly transports = new WeakMap<UplinkLease, AbortSignal>();
  private readonly routes = new Map<string, RouteSlot>();
  private readonly enabling = new Map<string, { target: string; result: Promise<UplinkEnableResult> }>();
  private readonly unsubscribe: () => void;
  private readonly lifetime = new AbortController();
  private readonly healthTimer?: NodeJS.Timeout;
  private healthFlight?: Promise<void>;
  private healthFailures = 0;
  private pendingFlight?: Promise<void>;
  private network = new AbortController();
  private credentials: CredentialState = "ready";
  private readonly background = new Map<string, Promise<unknown>>();
  private readonly paused = new Set<() => void>();
  private networkGeneration = 0;
  private helperGeneration = 0;

  constructor(private readonly options: UplinkOrchestratorOptions) {
    this.now = options.now ?? Date.now;
    const budget = options.coldTimeoutMs ?? 30_000;
    this.budget = Number.isFinite(budget) ? Math.max(30_000, Math.min(45_000, Math.floor(budget))) : 30_000;
    this.unsubscribe = options.store.registry.onInvalidated((hostId, revision) => {
      const slot = this.routes.get(hostId);
      // Loading a binding for the first time registers its revision as well.
      if (slot?.revision !== undefined && slot.revision !== revision) {
        slot.controller.abort(new Error("Uplink binding invalidated"));
        slot.transport?.controller.abort();
        this.routes.delete(hostId);
      }
    });
    const interval = options.healthIntervalMs ?? 15_000;
    if (interval > 0) {
      this.healthTimer = setInterval(() => { void this.checkHelperHealth().catch(() => undefined); }, interval);
      this.healthTimer.unref();
    }
  }

  get networkEpoch(): number { return this.networkGeneration; }
  get helperEpoch(): number { return this.helperGeneration; }

  getState(hostId: string): HostUplinkRuntimeState {
    return { ...(this.routes.get(hostId)?.state ?? initialState(hostId)), credentialState: this.credentials };
  }

  async attachDirectAddress(input: UplinkAttachDirectAddressInput): Promise<HostBinding> {
    const { store, directAddress: adapter } = this.options;
    const { localHostId, address, routePolicy = "auto" } = input;
    const signal = this.lifetime.signal;
    if (!adapter || !isDirectAddress(address)) throw new Error("Invalid direct SSH address");
    const host = await adapter.getHost(localHostId);
    const binding = await store.getBinding(localHostId);
    const space = await store.getSpace();
    if (!host || !binding || !space?.enabled || !sameSpace(space, binding) ||
        host.address !== syntheticAddress(binding.uplinkHostId) || binding.routePolicy !== "uplink-only") {
      throw new Error("Expected a bound synthetic Uplink host");
    }
    await this.assertBinding(host, binding, signal);
    const sshPort = input.sshPort ?? host.sshPort;
    const target = { username: host.username, sshPort, address };
    const next = { ...host, ...target, updatedAt: new Date(this.now()).toISOString() };
    if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535 || adapter.isLocalHost(next)) {
      throw new Error("Invalid direct SSH target");
    }
    const keys = await adapter.hostKeys(binding);
    let saved: HostBinding;
    const commit = async () => {
      const current = await adapter.getHost(localHostId);
      if (!current || targetSignature(current) !== targetSignature(host)) throw new Error("Uplink host changed");
      await this.assertBinding(current, binding, signal);
      await adapter.saveHost({ ...current, ...target, updatedAt: next.updatedAt });
      try {
        // A target change advances the shared registry, cancelling outstanding routes and leases.
        saved = await store.saveBinding({
          ...binding, boundTarget: target, routePolicy, sshHostKeys: keys, capabilities: undefined,
        }, binding.bindingRevision);
      } catch (error) {
        const latest = await adapter.getHost(localHostId);
        if (latest && targetSignature(latest) === targetSignature(target)) await adapter.saveHost(current);
        throw error;
      }
    };
    if (keys.length) {
      await writeVerifiedKnownHosts({
        ...target, directAddress: address, uplinkHostId: binding.uplinkHostId,
        sshPath: adapter.sshPath, knownHostsPath: adapter.knownHostsPath,
      }, keys, commit);
    } else await commit();
    adapter.invalidateHost(localHostId, binding.bindingRevision);
    await adapter.closeHost?.(host);
    await adapter.hostsChanged();
    return saved!;
  }

  enableHost(host: HostRecord): Promise<UplinkEnableResult> {
    if (isSyntheticUplinkAddress(host.address)) return Promise.reject(new Error("Synthetic Uplink host requires up"));
    const target = targetSignature(host);
    const current = this.enabling.get(host.id);
    if (current) return current.target === target ? current.result : Promise.reject(new Error("Host target changed"));
    const result = this.enroll({ ...host }).catch((error) => {
      this.noteCredentialError(error);
      throw error;
    }).finally(() => this.enabling.delete(host.id));
    this.enabling.set(host.id, { target, result });
    return result;
  }

  private async enroll(host: HostRecord): Promise<UplinkEnableResult> {
    const { store, onboarding: ssh } = this.options;
    this.lifetime.signal.throwIfAborted();
    if (!ssh) throw new Error("Uplink onboarding adapter unavailable");
    const { space, operations, bindings } = await store.read();
    if (!space?.enabled) throw new Error("Uplink Space disabled");
    const { address, username, sshPort } = host;
    const target = { address, username, sshPort };
    const localHostId = host.id;
    const { relayUrl, spaceId } = space;
    const previous = bindings.find((b) => b.localHostId === localHostId);
    if (!previous) store.registry.observeTarget(host);
    const revision = store.registry.getRevision(localHostId);
    const prior = operations.filter((op) => op.localHostId === localHostId && sameSpace(op, space) &&
      targetSignature(op.target) === targetSignature(target)).at(-1);
    const timestamp = () => new Date(this.now()).toISOString();
    const resumable = prior && (prior.stage !== "committed" || (previous?.uplinkHostId === prior.uplinkHostId &&
      previous?.noisePubKey === prior.noisePubKey && previous?.capabilities && sameSpace(previous, space) &&
      targetSignature(previous.boundTarget) === targetSignature(host)));
    let op: UplinkOnboardingOperation = resumable ? prior : {
      operationId: randomUUID(), target, localHostId, relayUrl, spaceId,
      stage: "preflight", startedAt: timestamp(), updatedAt: timestamp(),
    };
    const done = (stage: Stage) => stages.indexOf(op.stage as Stage) >= stages.indexOf(stage);
    const assertCurrent = () => {
      this.lifetime.signal.throwIfAborted();
      if (store.registry.getRevision(localHostId) !== revision) throw new Error("Host changed during Uplink onboarding");
    };
    const checkpoint = async (stage: Stage, binding?: HostBinding) => {
      assertCurrent();
      op = { ...op, stage, updatedAt: timestamp(), lastError: undefined };
      await store.saveOperation(op, binding);
    };
    if (!resumable || op.stage === "failed") await checkpoint("preflight");

    // Inspect on *every* attempt, including a lost acknowledgement of the final atomic rename.
    const inspection = await ssh.inspect(host, space);
    assertCurrent();
    if (!inspection.fingerprintConfirmed) throw new Error("SSH fingerprint confirmation required");
    if ((inspection.spaceId || inspection.relayUrl || inspection.uplinkHostId) &&
        (!inspection.spaceId || !inspection.relayUrl ||
          !sameSpace({ spaceId: inspection.spaceId, relayUrl: inspection.relayUrl }, space))) {
      throw new Error("Remote instance belongs to another relay or Space");
    }
    checkIdentity(op, inspection);
    if (done("committed") && previous?.capabilities) {
      if (inspection.running) return { operationId: op.operationId, binding: previous, capabilities: previous.capabilities };
      // A committed operation is immutable. Pin the same identity through a new repair,
      // including retries after an interrupted restart or capability check.
      op = { ...op, operationId: randomUUID(), startedAt: timestamp() };
      await checkpoint("preflight");
    }
    const { operationId } = op;
    if (!inspection.homeExecutable || !inspection.caAvailable) throw new Error("Uplink preflight failed: HOME or CA");
    const context = { host, operationId, space, inspection };
    const clientPub = await ssh.clientPublicKey(space);
    if (!clientPub) throw new Error("CredentialMissing");
    let identity: Identity;
    if (inspection.uplinkHostId) {
      identity = verifiedIdentity(op, inspection);
      // Another Mac may have completed registration between our staged/identity checkpoints.
      // The store permits a direct preflight -> authorized transition only from preflight.
      op = { ...op, noisePubKey: identity.noisePubKey, uplinkHostId: identity.uplinkHostId };
      if (op.stage === "staged") await checkpoint("identity-persisted");
      if (op.stage === "identity-persisted") await checkpoint("registered");
    } else {
      if (!done("staged")) {
        const artifact = await ssh.resolveArtifact(context);
        if (!normalizeReleaseVersion(artifact.version) || (inspection.version && !normalizeReleaseVersion(inspection.version))) {
          throw new Error("Cannot compare Uplink versions safely");
        }
        if (!inspection.version || compareSemver(inspection.version, artifact.version) < 0) {
          if (inspection.homeFreeKiB * 1024 < artifact.bytes) throw new Error("Insufficient space in HOME");
          assertCurrent();
          const uploaded = await ssh.stageAtomic(context, artifact);
          if (!/^[a-f0-9]{64}$/iu.test(artifact.sha256) || uploaded.sha256 !== artifact.sha256) {
            throw new Error("Uplink SHA-256 mismatch");
          }
        }
        await checkpoint("staged");
      }
      if (!done("identity-persisted")) {
        assertCurrent();
        const persisted = await ssh.persistIdentity(context);
        if (!persisted.noisePubKey || (inspection.noisePubKey && persisted.noisePubKey !== inspection.noisePubKey)) {
          throw new Error("Remote identity was not preserved");
        }
        op = { ...op, noisePubKey: persisted.noisePubKey };
        await checkpoint("identity-persisted");
      }
      const noisePubKey = op.noisePubKey;
      if (!noisePubKey) throw new Error("Missing persisted Uplink identity");
      const register = async () => {
        const joinToken = await ssh.issueJoinToken(space, operationId);
        assertCurrent();
        return ssh.register(context, { joinToken, noisePubKey, clientPub });
      };
      const registered = await register().catch((error) => {
        if (!/^(JoinTokenExpired|join_token_expired)$/u.test(errorCode(error))) throw error;
        return register();
      });
      identity = verifiedIdentity(op, registered);
      op = { ...op, uplinkHostId: identity.uplinkHostId };
      await checkpoint("registered");
    }
    const same = previous && sameSpace(previous, space) && previous.uplinkHostId === identity.uplinkHostId &&
      previous.noisePubKey === identity.noisePubKey && targetSignature(previous.boundTarget) === targetSignature(host);
    if (!done("authorized")) {
      assertCurrent();
      // An owner-managed host rejects direct grant changes. Repair keeps its signed
      // roster intact and verifies the existing client's access after restart.
      if (!same || inspection.rosterVersion === undefined) await ssh.authorize(context, identity, clientPub);
      await checkpoint("authorized");
    }
    let persistence = inspection.persistence;
    if (!inspection.running) {
      assertCurrent();
      persistence = await ssh.startService(context, identity);
    }
    if (!done("service-started")) await checkpoint("service-started");
    await bounded(this.budget, (signal) => ssh.waitForActive(context, identity, signal), this.lifetime.signal);
    if (!done("control-online")) await checkpoint("control-online");

    // Capabilities aren't in the operation schema. Re-check after a crash at ssh-verified.
    const deadline = this.now() + this.budget;
    const capabilities = await verifyCapabilities(ssh, context, identity, persistence, deadline, this.now, this.lifetime.signal);
    if (!done("ssh-verified")) await checkpoint("ssh-verified");
    const currentSpace = await store.getSpace();
    if (!currentSpace?.enabled || !sameSpace(currentSpace, space) || currentSpace.clientId !== space.clientId) {
      throw new Error("Uplink Space changed during onboarding");
    }
    const binding: HostBinding = {
      ...(same ? previous : {}),
      ...identity, localHostId, relayUrl, spaceId, boundTarget: target, fingerprint: space.fingerprint,
      bindingId: same ? previous.bindingId : randomUUID(), bindingRevision: same ? previous.bindingRevision : 0,
      routePolicy: previous?.routePolicy ?? "auto", enrolledAt: same ? previous.enrolledAt : timestamp(), capabilities,
    };
    await checkpoint("committed", binding);
    const saved = await store.resolveValidBinding(host);
    if (!saved.valid || saved.binding.bindingId !== binding.bindingId) throw new Error("Uplink binding changed during commit");
    return { operationId, binding: saved.binding, capabilities };
  }

  /** up has already registered and attested the host. Never repeat direct SSH preflight. */
  async verifyUpHost(
    host: HostRecord, binding: HostBinding, space: UplinkSpaceConfig, operationId: string,
    progress: (stage: "relay-online" | "ssh-ready") => Promise<void>, cancel: AbortSignal,
  ): Promise<UplinkCapabilityReport> {
    const { store, onboarding: ssh } = this.options;
    if (!ssh || binding.routePolicy !== "uplink-only" || !isSyntheticUplinkAddress(host.address)) {
      throw new Error("Expected an attested Uplink host");
    }
    const signal = AbortSignal.any([cancel, this.lifetime.signal]);
    const context = { host, space, operationId, binding };
    const timestamp = () => new Date(this.now()).toISOString();
    const assertCurrent = async () => {
      await this.assertBinding(host, binding, signal);
      const current = await store.getSpace();
      signal.throwIfAborted();
      if (!current?.enabled || !sameSpace(current, binding) || current.clientId !== space.clientId ||
          current.fingerprint !== space.fingerprint) throw new Error("Uplink Space changed during verification");
    };
    await assertCurrent();
    let op = await store.getOperation(operationId);
    if (op?.stage === "committed" && binding.capabilities) return binding.capabilities;
    if (!op) {
      op = {
        operationId, localHostId: host.id, target: binding.boundTarget, spaceId: binding.spaceId,
        relayUrl: binding.relayUrl, uplinkHostId: binding.uplinkHostId, noisePubKey: binding.noisePubKey,
        stage: "service-started", startedAt: timestamp(), updatedAt: timestamp(),
      };
      await store.saveOperation(op);
    }
    checkIdentity(op, binding);
    await bounded(this.budget, (s) => ssh.waitForActive(context, binding, s), signal);
    await assertCurrent();
    if (op.stage === "service-started") {
      op = { ...op, stage: "control-online", updatedAt: timestamp() };
      await store.saveOperation(op);
    }
    await progress("relay-online");
    const report = await verifyCapabilities(ssh, context, binding, undefined, this.now() + this.budget, this.now, signal,
      () => progress("ssh-ready"));
    await assertCurrent();
    if (!report.sshLogin) {
      await store.saveBinding({ ...binding, capabilities: report });
      return report;
    }
    await store.saveOperation({ ...op, stage: "ssh-verified", updatedAt: timestamp() });
    await assertCurrent();
    await store.saveOperation({ ...op, stage: "committed", updatedAt: timestamp() }, { ...binding, capabilities: report });
    return report;
  }

  /** Suitable for KeychainSshRunner. Unbound hosts retain the original direct path. */
  readonly resolveRoute = (host: HostRecord) => this.resolve({ ...host }, true);
  /** Standalone PTYs must not inherit a ControlPath from ~/.ssh/config. */
  readonly resolveTerminalRoute = (host: HostRecord) => this.resolve({ ...host }, false);

  private async resolve(host: HostRecord, reuse: boolean): Promise<UplinkLease | undefined> {
    this.lifetime.signal.throwIfAborted();
    let slot = this.routes.get(host.id);
    const target = targetSignature(host);
    if (!slot || slot.target !== target) {
      slot?.controller.abort(new Error("SSH target changed"));
      slot?.transport?.controller.abort();
      slot = { target, controller: new AbortController(), state: initialState(host.id) };
      this.routes.set(host.id, slot);
    }
    const signal = slot.controller.signal;
    const deadline = this.now() + this.budget;
    const selection = slot.selection ??= bounded(this.budget, (s) => this.select(host, slot, s), signal);
    try {
      const { binding, direct } = await selection;
      signal.throwIfAborted();
      if (!binding) return undefined;
      if (direct) {
        return this.trackTransport(slot, freezeLease({
          leaseId: randomUUID(), profile: this.options.profile, localHostId: host.id,
          bindingId: binding.bindingId, bindingRevision: binding.bindingRevision,
          route: "direct", generation: 0, sshPrefixArgs: [], sshEnvOverrides: {}, disableMosh: false,
        }));
      }

      const lease = await bounded(remaining(deadline, this.now), (s) =>
        withColdSlot(host.id, s, () => this.borrow(host, binding, deadline, reuse, s)), signal);
      signal.throwIfAborted();
      issuedLeases.set(lease, { signal, now: this.now });
      if (slot.selection !== selection && slot.transport?.route === "direct") throw new Error("Uplink route changed");
      Object.assign(slot.state, { routeStatus: "uplink-ready", activeRoute: "uplink", relayHostOnline: true });
      return this.trackTransport(slot, lease);
    } catch (error) {
      if (!signal.aborted && slot.selection === selection) {
        this.noteCredentialError(error);
        const conflict = /identity_conflict|revoked/iu.test(errorCode(error));
        slot.state.identityConflict = conflict;
        slot.state.routeStatus = conflict || this.credentials !== "ready" || !slot.state.bindingValid ? "blocked" : "offline";
        slot.state.activeRoute = "none";
        slot.state.relayHostOnline = false;
        slot.state.lastError = conflict ? "Uplink identity_conflict or revoked" : "Uplink route unavailable";
        // If Uplink itself is down, allow an immediate two-probe direct recovery.
        if (slot.recovery) slot.recovery = { failures: 0, successes: 0 };
      }
      throw error;
    } finally {
      if (slot.selection === selection) slot.selection = undefined;
    }
  }

  private async select(host: HostRecord, slot: RouteSlot, signal: AbortSignal) {
    const { store } = this.options;
    const resolved = await store.resolveValidBinding(host);
    signal.throwIfAborted();
    const { state } = slot;
    state.lastError = undefined;
    state.identityConflict = false;
    state.bindingValid = resolved.valid;
    state.bindingInvalidReason = resolved.valid ? undefined : resolved.reason;
    if (isSyntheticUplinkAddress(host.address) && (!resolved.valid || resolved.binding.routePolicy !== "uplink-only")) {
      throw new Error("Synthetic host requires a valid uplink-only binding");
    }
    if (!resolved.valid) {
      if (resolved.reason === "target-changed") {
        state.routePolicy = resolved.binding.routePolicy;
        throw new Error("Uplink binding target changed");
      }
      state.routeStatus = "direct-ready";
      state.activeRoute = "direct";
      return { direct: true };
    }
    const { binding } = resolved;
    if (slot.binding?.routePolicy !== binding.routePolicy || slot.binding.bindingId !== binding.bindingId) {
      slot.directUntil = undefined;
      slot.recovery = undefined;
    }
    slot.binding = binding;
    slot.revision = binding.bindingRevision;
    if (store.registry.getRevision(host.id) !== binding.bindingRevision) {
      state.bindingValid = false;
      throw new Error("Stale Uplink binding");
    }
    state.routePolicy = binding.routePolicy;
    state.capabilities = binding.capabilities;
    let direct = binding.routePolicy === "ssh-only";
    if (binding.routePolicy === "auto") {
      const recovery = slot.recovery;
      if (slot.directUntil && this.now() < slot.directUntil) {
        direct = true;
      } else if (recovery && recovery.next !== undefined) {
        // A working Uplink never waits for a direct probe, even after residency expires.
        if (!recovery.probing && this.now() >= recovery.next) {
          recovery.probing = true;
          void this.probeRecovery(host, binding, slot, recovery);
        }
      } else {
        state.routeStatus = "probing-direct";
        const run = this.options.runProbe ?? runSshProbe;
        let result = await probeDirect(host, run, signal);
        signal.throwIfAborted();
        if (result === "ready" && recovery) result = await probeDirect(host, run, signal);
        signal.throwIfAborted();
        if (result === "interactive-jump") state.lastError = "ProxyJump requires interactive authentication";
        direct = result === "ready";
        if (direct) {
          await this.assertBinding(host, binding, signal);
          slot.directUntil = this.now() + directCacheMs;
        } else this.holdUplink(slot);
      }
    }
    if (direct) {
      slot.recovery = undefined;
      state.routeStatus = "direct-ready";
      state.activeRoute = "direct";
    } else {
      state.routeStatus = "connecting-uplink";
      const space = await store.getSpace();
      signal.throwIfAborted();
      if (!space?.enabled || !sameSpace(space, binding) || !isValidUplinkHostId(binding.uplinkHostId) ||
          (binding.fingerprint && binding.fingerprint !== space.fingerprint)) {
        state.bindingValid = false;
        throw new Error("Invalid or disabled Uplink Space");
      }
      this.requireCredentials();
    }
    return { binding, direct };
  }

  private holdUplink(slot: RouteSlot): void {
    slot.directUntil = undefined;
    slot.recovery = { next: this.now() + recoveryDelays[0], failures: 0, successes: 0 };
  }

  private async probeRecovery(host: HostRecord, binding: HostBinding, slot: RouteSlot, recovery: NonNullable<RouteSlot["recovery"]>) {
    const signal = slot.controller.signal;
    try {
      const result = await probeDirect(host, this.options.runProbe ?? runSshProbe, signal);
      if (result === "ready") {
        await this.assertBinding(host, binding, signal);
        if (slot.recovery !== recovery) return;
        if (++recovery.successes === 2) {
          // Commit on the next selection, after checking the binding again.
          slot.directUntil = this.now() + directCacheMs;
          slot.recovery = undefined;
        } else recovery.next = this.now() + confirmDirectMs;
        return;
      }
    } catch {
      if (signal.aborted) return;
    } finally {
      recovery.probing = false;
    }
    recovery.successes = 0;
    recovery.next = this.now() + recoveryDelays[Math.min(++recovery.failures, recoveryDelays.length - 1)];
  }

  /** Long-lived forwards follow route changes, independently of short-lived probe cancellation. */
  private trackTransport(slot: RouteSlot, lease: UplinkLease): UplinkLease {
    if (slot.transport?.route !== lease.route) {
      const previous = slot.transport;
      slot.transport = { route: lease.route, controller: new AbortController() };
      previous?.controller.abort(previous.route === "direct" ? new DirectRouteLost() : undefined);
    }
    this.transports.set(lease, slot.transport.controller.signal);
    return lease;
  }

  routeSignal(lease: UplinkLease): AbortSignal | undefined {
    return this.transports.get(lease);
  }

  private async assertBinding(host: HostRecord, binding: HostBinding, signal: AbortSignal) {
    const { store } = this.options;
    const latest = await store.resolveValidBinding(host);
    signal.throwIfAborted();
    if (!latest.valid || latest.binding.bindingId !== binding.bindingId ||
        latest.binding.bindingRevision !== binding.bindingRevision || latest.binding.routePolicy !== binding.routePolicy ||
        store.registry.getRevision(host.id) !== binding.bindingRevision) throw new Error("Stale Uplink binding");
  }

  private async borrow(host: HostRecord, binding: HostBinding, deadline: number, reuse: boolean, signal: AbortSignal) {
    const { helper, profile } = this.options;
    const identity = await helper.resolveLease(binding, remaining(deadline, this.now), signal);
    signal.throwIfAborted();
    if (!identity.leaseId || identity.profile !== profile || identity.localHostId !== host.id ||
        identity.bindingId !== binding.bindingId || identity.bindingRevision !== binding.bindingRevision ||
        !Number.isSafeInteger(identity.generation) || identity.generation < 0 ||
        (this.helperEpoch && identity.generation !== this.helperEpoch)) {
      throw new Error("Stale Uplink helper lease");
    }
    this.helperGeneration ||= identity.generation;
    await this.assertBinding(host, binding, signal);
    const { binaryPath, socketPath, controlDir } = this.options.resolvePaths();
    const { uplinkHostId, bindingRevision, bindingId } = binding;
    const { generation, leaseId } = identity;
    const path = buildUplinkControlPath(controlDir, { ...binding.boundTarget, profile, uplinkHostId, bindingRevision, generation });
    const controlPath = reuse && Buffer.byteLength(path) <= 85 && !/[\s%"\\]/u.test(path) ? path : "none";
    const ms = remaining(deadline, this.now);
    // Translate the daemon ID before issuing the lease. Cloning afterwards would lose its abort signal.
    const proxy = `${quoteProxy(binaryPath)} proxy --socket ${quoteProxy(socketPath)} --host ${quoteProxy(wireId(uplinkHostId))} --deadline-ms ${ms}`;
    return freezeLease({
      leaseId, profile, localHostId: host.id, bindingId, bindingRevision, route: "uplink", generation,
      sshPrefixArgs: [
        "-o", `ProxyCommand=${proxy}`, "-o", "StrictHostKeyChecking=yes",
        "-o", `ControlPath=${controlPath}`, "-o", `ConnectTimeout=${Math.ceil(ms / 1000)}`,
      ],
      sshEnvOverrides: { SHELL: "/bin/sh" }, disableMosh: true, connectDeadlineMs: deadline, controlPath,
    });
  }

  /** A fresh reachability probe never has authority to retire an existing master. */
  async onDirectMasterEnded(host: HostRecord, reason: "io-failure" | "heartbeat-timeout" | "drained", lease?: UplinkLease): Promise<void> {
    const slot = this.routes.get(host.id);
    if (slot && slot.target !== targetSignature(host)) return;
    if (lease && (!slot || lease.route !== "direct" || lease.localHostId !== host.id ||
        slot.binding?.bindingId !== lease.bindingId || slot.revision !== lease.bindingRevision ||
        this.options.store.registry.getRevision(host.id) !== lease.bindingRevision ||
        !slot.transport || this.routeSignal(lease) !== slot.transport.controller.signal || slot.transport.controller.signal.aborted)) return;
    if (reason !== "drained" && slot?.binding?.routePolicy === "auto" && slot.state.bindingValid) {
      this.cancelSelection(slot, "Direct transport failed");
      this.holdUplink(slot);
      slot.state.routeStatus = "connecting-uplink";
      slot.transport?.controller.abort(new DirectRouteLost());
      slot.transport = undefined;
    }
    await this.options.closeDirectMaster(host);
  }

  private cancelSelection(slot: RouteSlot, reason: string): void {
    slot.controller.abort(new Error(reason));
    slot.controller = new AbortController();
    slot.selection = undefined;
    slot.directUntil = undefined;
    slot.state.routeStatus = "offline";
    slot.state.activeRoute = "none";
  }

  /** Policy edits keep the binding and PTYs. Only incompatible forwards need to reconnect. */
  onRoutePolicyChanged(binding: HostBinding): void {
    const { localHostId, routePolicy, bindingRevision } = binding;
    const slot = this.routes.get(localHostId);
    if (!slot || slot.target !== targetSignature(binding.boundTarget) ||
        this.options.store.registry.getRevision(localHostId) !== bindingRevision) return;
    this.cancelSelection(slot, "Uplink route policy changed");
    slot.binding = binding;
    slot.revision = bindingRevision;
    slot.recovery = undefined;
    slot.state.routePolicy = routePolicy;
    slot.state.lastError = undefined;
    const previous = slot.transport;
    if (!previous) return;
    const direct = previous.route === "direct";
    if ((direct && routePolicy === "uplink-only") || (!direct && routePolicy === "ssh-only")) {
      slot.transport = undefined;
      slot.state.routeStatus = direct ? "connecting-uplink" : "offline";
      previous.controller.abort(direct ? new DirectRouteLost() : undefined);
      return;
    }
    slot.state.activeRoute = previous.route;
    slot.state.routeStatus = direct ? "direct-ready" : "uplink-ready";
    if (!direct && routePolicy === "auto") this.holdUplink(slot);
  }

  onUplinkDisconnected(hostId: string): void {
    const slot = this.routes.get(hostId);
    if (!slot) return;
    const directReady = slot.state.routeStatus === "direct-ready";
    this.cancelSelection(slot, "Uplink disconnected");
    if (slot.transport?.route === "uplink") {
      slot.transport.controller.abort();
      slot.transport = undefined;
    }
    if (slot.recovery) slot.recovery = { failures: 0, successes: 0 };
    slot.state.relayHostOnline = false;
    if (directReady) {
      slot.state.routeStatus = "direct-ready";
      slot.state.activeRoute = "direct";
    }
  }

  onWake(): Promise<void> { return this.onNetworkChanged(); }

  onNetworkChanged(): Promise<void> {
    this.networkGeneration++;
    this.network.abort(new Error("Network changed"));
    this.network = new AbortController();
    for (const slot of this.routes.values()) {
      this.cancelSelection(slot, "Network changed");
      if (slot.recovery) slot.recovery = { next: this.now(), failures: 0, successes: 0 };
    }
    return this.refreshProxy();
  }

  private async refreshProxy(): Promise<void> {
    const signal = AbortSignal.any([this.network.signal, this.lifetime.signal]);
    await bounded(this.options.healthTimeoutMs ?? 3_000, async (s) => {
      const space = await this.options.store.getSpace();
      if (!space?.enabled) return;
      const pac = space.bypassSystemProxy ? ["DIRECT"] : await this.options.resolveProxy(space.relayUrl);
      s.throwIfAborted();
      const proxyCandidates = typeof pac === "string" ? pac.split(";").map((v) => v.trim()).filter(Boolean) : pac;
      await this.options.helper.setProxyConfig({ proxyCandidates, bypassSystemProxy: space.bypassSystemProxy }, s);
    }, signal);
  }

  checkHelperHealth(): Promise<void> {
    return this.healthFlight ??= this.checkHealth().finally(() => { this.healthFlight = undefined; });
  }

  private async checkHealth(): Promise<void> {
    const { helper, profile, healthTimeoutMs = 3_000 } = this.options;
    const signal = this.lifetime.signal;
    const ping = async () => {
      const health = await bounded(healthTimeoutMs, (s) => helper.health(s), signal);
      if (!health.healthy || health.profile !== profile || !Number.isSafeInteger(health.helperEpoch) ||
          health.helperEpoch < this.helperEpoch) throw new Error("Invalid helper handshake");
      return health;
    };
    let health: HelperHealth;
    let restarted = false;
    try {
      health = await ping();
    } catch (error) {
      signal.throwIfAborted();
      if (this.noteCredentialError(error)) {
        this.healthFailures = 0;
        return;
      }
      if (++this.healthFailures < 2) throw error;
      this.healthFailures = 0;
      for (const id of this.routes.keys()) this.onUplinkDisconnected(id);
      await bounded(healthTimeoutMs, (s) => helper.restart(s), signal);
      this.helperGeneration++;
      restarted = true;
      health = await ping();
    }
    this.healthFailures = 0;
    if (this.helperEpoch && health.helperEpoch !== this.helperEpoch) {
      for (const id of this.routes.keys()) this.onUplinkDisconnected(id);
      restarted = true;
    }
    this.helperGeneration = health.helperEpoch;
    if (this.noteCredentialError(health.lastError)) return;
    if (restarted || health.proxyRefreshRequired) await this.refreshProxy();
    if (this.credentials === "locked" && !health.lastError) await this.onCredentialsAvailable();
  }

  private noteCredentialError(error: unknown) {
    const state = credentialState(error);
    if (state) this.credentials = state;
    return state;
  }

  private requireCredentials(): void {
    if (this.credentials === "locked") throw new Error("CredentialLocked");
    if (this.credentials === "missing") throw new Error("CredentialMissing");
    if (this.credentials === "interaction-required") throw new Error("InteractionRequired");
  }

  /** Deduplicate only before dispatch. An error from the command itself is always final. */
  runBackground<T>(key: string, host: HostRecord, run: (lease?: UplinkLease) => Promise<T>): Promise<T> {
    const snapshot = { ...host };
    const id = JSON.stringify([snapshot.id, targetSignature(snapshot), key]);
    const existing = this.background.get(id);
    if (existing) return existing as Promise<T>;
    const task = (async () => {
      const { store } = this.options;
      if (this.credentials === "locked") await store.resolveValidBinding(snapshot);
      let pausedRevision: number | undefined;
      const assertCurrent = () => {
        this.lifetime.signal.throwIfAborted();
        if (pausedRevision !== undefined && store.registry.getRevision(snapshot.id) !== pausedRevision) {
          throw new Error("Uplink binding changed while paused");
        }
      };
      for (;;) {
        assertCurrent();
        let lease: UplinkLease | undefined;
        try {
          this.requireCredentials();
          lease = await this.resolveRoute(snapshot);
        } catch (error) {
          if (this.noteCredentialError(error) !== "locked") throw error;
          pausedRevision = store.registry.getRevision(snapshot.id);
          await new Promise<void>((resume) => this.paused.add(resume));
          continue;
        }
        assertCurrent();
        return run(lease);
      }
    })().finally(() => this.background.delete(id));
    this.background.set(id, task);
    return task;
  }

  async onCredentialsAvailable(): Promise<void> {
    this.credentials = "ready";
    for (const resume of this.paused) resume();
    this.paused.clear();
    await this.processPendingOps();
  }

  processPendingOps(): Promise<void> {
    if (this.pendingFlight) return this.pendingFlight;
    const flight = this.drainPending().finally(() => {
      if (this.pendingFlight === flight) this.pendingFlight = undefined;
    });
    return this.pendingFlight = flight;
  }

  /** Foreground requests share the replay queue. Never race a wake or cold-start retry. */
  async runPendingOp(op: PendingUplinkOp): Promise<void> {
    const previous = this.pendingFlight ?? Promise.resolve();
    const next = previous.then(() => this.drainPending(op.opId)).finally(() => {
      if (this.pendingFlight === next) this.pendingFlight = undefined;
    });
    this.pendingFlight = next;
    await next;
    if ((await this.options.store.listPendingOps()).some((pending) => pending.opId === op.opId)) {
      throw new Error(`Uplink ${op.opType} failed`);
    }
  }

  private async drainPending(only?: string): Promise<void> {
    const { store, executePendingOp, reconcilePendingOp } = this.options;
    if (!executePendingOp || this.credentials !== "ready") return;
    for (const op of await store.listPendingOps()) {
      if (only && op.opId !== only) continue;
      this.lifetime.signal.throwIfAborted();
      // The store rechecks relay + revision under its writer lock. An operation can
      // outlive local removal, but cannot cross a later re-enrollment.
      if (!await store.markPendingOpStatus(op.opId, "in-progress")) continue;
      if (op.status === "in-progress") {
        let outcome;
        try {
          outcome = await reconcilePendingOp?.(op);
        } catch (error) {
          // Keep an uncertain mutation in-progress even if reconciliation itself goes offline.
          if (this.noteCredentialError(error)) return;
          continue;
        }
        if (outcome === "completed") {
          await store.completePendingOp(op.opId, op.bindingRevision);
          continue;
        }
        if (outcome !== "not-started" || !await store.markPendingOpStatus(op.opId, "in-progress")) continue;
      }
      this.lifetime.signal.throwIfAborted();
      try {
        await executePendingOp(op);
      } catch (error) {
        const state = this.noteCredentialError(error);
        if (state) {
          await store.markPendingOpStatus(op.opId, "pending", state);
          return;
        }
        // A lost reply is not evidence of failure. Reconcile before dispatching again.
        if (errorCode(error) !== "OutcomeUnknown") await store.markPendingOpStatus(op.opId, "failed", "Uplink operation failed");
        continue;
      }
      await store.completePendingOp(op.opId, op.bindingRevision);
    }
  }

  dispose(): void {
    clearInterval(this.healthTimer);
    this.unsubscribe();
    this.lifetime.abort(new Error("Uplink orchestrator disposed"));
    for (const slot of this.routes.values()) {
      slot.controller.abort(this.lifetime.signal.reason);
      slot.transport?.controller.abort();
    }
    this.routes.clear();
    for (const resume of this.paused) resume();
    this.paused.clear();
  }
}
