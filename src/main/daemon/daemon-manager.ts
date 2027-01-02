// Moshi's side of the daemons on this machine: connect to (or start) the daemon Moshi uses, find
// older daemons of the same protocol that still run terminals, route each terminal's requests to
// the daemon that owns it, and reconnect (relaunching, which cold-restores) when the daemon goes.
//
// Local upgrades start a replacement alongside proven owners. Compatible Rust hosts can
// transfer live PTYs, otherwise the older daemon drains. Keep a busy legacy daemon without
// owner proof as the only creator to prevent duplicate cold restores.
// Nothing here imports Electron; electron-daemon.ts supplies the paths.
//
// The same terminal id can be listed by two daemons only after one restored a terminal the other
// still ran (older daemons took a running daemon of another build for dead): one copy is used and
// listed, the original (lowest restore generation), and the other's events are not passed on.
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import {
  compareDaemonVersions,
  daemonEndpointPaths,
  endpointNamePrefix,
  type DaemonEndpointPaths,
} from "../../daemon/daemon-paths";
import { processIsGone } from "../../daemon/endpoint/daemon-pid-file";
import { endpointIsProvenDead, probeSocketConnect } from "../../daemon/endpoint/daemon-endpoint-probe";
import type { TerminalDaemonDiagnostic } from "../../shared/settings/terminal-channels";
import type { TerminalDisconnectReason } from "../../shared/contracts";
import type { TerminalSnapshot } from "../../daemon/protocol/terminal-snapshot";
import {
  BINARY_WRITE_CAPABILITY,
  GUARDED_FOREGROUND_COMMAND_CAPABILITY,
  HANDOVER_CAPABILITY,
  OWNER_PROOF_CAPABILITY,
  PROTOCOL_VERSION,
  type AttachBarrier,
  type DaemonIdentity,
  type CreateTerminalRequest,
  type DaemonEvent,
  type DaemonShellEvent,
  type DaemonClientRequestMap,
  type DaemonClientRequestType,
  type TerminalInfo,
  type TerminalIdentity,
  type ExpectedTerminal,
  verifiesTerminalIdentity,
  INPUT_RECEIPT_CAPABILITY,
} from "../../daemon/protocol/daemon-protocol";
import {
  guardedExpectation, hasLineage, identityOf, inputKey, matchesPin, pinOf, requireMatch, sameInputStream, sameTerminal, staleTerminal, wirePin, type TerminalPin,
} from "./terminal-pin";
import { snapshotText } from "../terminal/daemon-pty";
import { screenAttachmentObserver, staleHistoryPage, type AuthorityScreen, type OutputPauseState, type ScreenAttachment } from "../terminal/terminal-screen-source";
import { waitWithSignal } from "../wait-with-signal";
import { DaemonClient, DaemonConnectionError, DaemonRequestError, callDaemonListener, type DaemonClientOptions, type DaemonRequestOptions } from "./daemon-client";
import { removeDeadDaemonLeftovers } from "./daemon-leftovers";
import { DaemonEndpointOccupiedError, launchDaemon, type DaemonLaunchOptions } from "./daemon-launcher";

export type DaemonEngine = "node" | "rust";

export interface DaemonEndpointId {
  engine: DaemonEngine;
  buildId: string;
  protocol: number;
  pid: number;
  nonce: string;
}

/** Engine metadata comes from the endpoint source. Legacy discoveries describe Node builds. */
export type DaemonEndpoint = DaemonEndpointPaths & Pick<DaemonClientOptions, "windowsRustHost" | "connectTimeoutMs" | "transport"> & {
  engine?: DaemonEngine;
  appVersion?: string;
};

/** Discovers and launches daemons for one host/profile, forwarding sockets when needed. */
export interface DaemonEndpointSource {
  /** A host constraint confirmed by discovery or launch, independent of the user's preference. */
  forcedEngine?(): DaemonEngine | undefined;
  /** The configured build, started if needed (legacy single-engine sources). */
  own(): Promise<DaemonEndpoint>;
  /** Initial discovery, including the configured build if running. Must not start daemons. */
  candidates?(): Promise<DaemonEndpoint[]>;
  /** All running endpoints, including draining ones. Reuse forwards for the connected names. */
  others(connected: ReadonlySet<string>): Promise<DaemonEndpoint[]>;
  /**
   * Optional multi-engine launcher. Returns an engine-tagged endpoint for the requested engine.
   * It must use owner-proof/restore-claim and preserve existing endpoints, including a retired
   * build of the requested engine. Endpoint names must be unique within the profile.
   */
  launchEngine?(engine: DaemonEngine): Promise<DaemonEndpoint & { engine: DaemonEngine }>;
  /** Compare opaque install IDs against the configured build for this engine. */
  isCurrentBuild?(id: Pick<DaemonEndpointId, "engine" | "buildId">): boolean;
  /** A busy endpoint remains selectable for rollback when its install ID cannot be relaunched. */
  preserveBusyAcrossEngines?: boolean;
  /** Positive proof of death on the endpoint's host. Forward failure alone is inconclusive. */
  isDead?(id: DaemonEndpointId): Promise<boolean>;
  /** Use local process evidence when a source supplies local native endpoints. */
  local?: boolean;
  /** Release only the forward that belonged to this connection. */
  invalidate?(paths: DaemonEndpoint, stalled: boolean): void;
  cleanup(): Promise<void>;
  /** Release transports only; daemons keep running. */
  close(): void;
}

export type DaemonManagerOptions = {
  /** Supplies remote endpoints or local native endpoints. */
  endpoints?: DaemonEndpointSource;
  engine?: DaemonEngine;
  newSessionTargetEngine?: DaemonEngine;
  runtimeDir: string;
  daemonVersion: string;
  /** Schema 2 remote builds use semver for precedence and opaque IDs for identity. */
  appVersion?: string;
  entryPath: string;
  execPath?: string;
  /** Resolves the executable and entry script right before launching a local daemon. */
  prepareLaunch?: () => Promise<{ execPath: string; entryPath: string }> | { execPath: string; entryPath: string };
  /** Parent directory containing isolated daemon host copies to prune during leftover cleanup. */
  daemonHostRootDir?: string;
  /** This build's own isolated daemon host directory, kept during leftover cleanup. */
  ownHostDir?: string;
  env?: NodeJS.ProcessEnv;
  extraArgs?: string[];
  startupTimeoutMs?: number;
  /** Delays between reconnect attempts after the own daemon drops; the last one repeats. */
  reconnectDelaysMs?: number[];
  /** How often other daemons are looked for again (and orphaned terminals adopted). */
  discoveryRefreshMs?: number;
  /** After another daemon's connection drops: when to ask this build's daemon to adopt its terminals. */
  orphanRestoreDelaysMs?: number[];
};

export type ManagedTerminal = TerminalInfo & { daemonVersion: string };

export type TerminalInputWriter = {
  write(payload: DaemonClientRequestMap["write"]["request"]): Promise<DaemonClientRequestMap["write"]["response"]>;
  close(): void;
};

type HandoverEvent = Extract<DaemonEvent, { event: "handover" | "handoverUnknown" }>;
type ClosedEvent = Extract<DaemonEvent, { event: "closed" }>;
type QueuedInput = {
  terminal: TerminalIdentity;
  size: number;
  type: "write" | "resize";
  payload: { id: string } & Record<string, unknown>;
};

function terminalMap(infos: TerminalInfo[]): Map<string, TerminalIdentity> {
  const result = new Map<string, TerminalIdentity>();
  for (const info of infos) {
    const terminal = identityOf(info);
    if (terminal) result.set(terminal.id, terminal);
  }
  return result;
}

// A failed proposal belongs to one ticket. Only a commit can decide ownership
// for the whole source, including when another desktop proposed the move.
type Transaction = {
  id?: string;
  target?: HandoverEvent["target"];
  state: "pending" | "cancel" | "unknown" | "committed";
  terminals?: TerminalIdentity[];
  beforeMove?: TerminalIdentity[];
  deadline: number;
  discovery?: Promise<void>;
  targetPoll?: Promise<void>;
};

const HANDOVER_WINDOW_MS = 8_000; // server/handover.rs TIMEOUT

type Connected = {
  paths: DaemonEndpoint;
  client: DaemonClient;
  id: DaemonEndpointId;
  identity: DaemonIdentity;
  acceptingTerminals?: boolean;
  moving?: Promise<void>;
  peerDecision?: () => void;
  transactions?: Map<string, Transaction>;
  transferred?: boolean;
  attemptedHandover?: boolean;
  inputWriters?: Map<DaemonClient, string>;
  terminals: Map<string, TerminalPin>;
  active?: Transaction;
  closing?: { endpoint: Connected; event: ClosedEvent }[];
  queuedInput?: { size: number; entries: QueuedInput[] };
};

type DaemonState = DaemonClientRequestMap["ping"]["response"];
type EndpointProbe = { paths: DaemonEndpoint; connected: Connected | null; provenDead?: boolean };

function sameEndpoint(a: DaemonEndpointId, b: DaemonEndpointId): boolean {
  return a.engine === b.engine && a.buildId === b.buildId && a.protocol === b.protocol
    && a.pid === b.pid && a.nonce === b.nonce;
}

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

function parseAppVersion(version?: string): { core: bigint[]; prerelease: string[] } | undefined {
  const match = version?.match(SEMVER);
  if (!match) return;
  const prerelease = match[4]?.split(".") ?? [];
  if (prerelease.some((part) => /^0\d+$/u.test(part))) return;
  return { core: match.slice(1, 4).map(BigInt), prerelease };
}

function compareAppVersions(a?: string, b?: string): number | undefined {
  const left = parseAppVersion(a);
  const right = parseAppVersion(b);
  if (!left || !right) return;
  for (let i = 0; i < left.core.length; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] < right.core[i] ? -1 : 1;
  }
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return Number(right.prerelease.length > 0) - Number(left.prerelease.length > 0);
  }
  for (let i = 0; i < Math.min(left.prerelease.length, right.prerelease.length); i++) {
    const x = left.prerelease[i];
    const y = right.prerelease[i];
    if (x === y) continue;
    const xNumeric = /^\d+$/u.test(x);
    const yNumeric = /^\d+$/u.test(y);
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return (xNumeric ? BigInt(x) < BigInt(y) : x < y) ? -1 : 1;
  }
  return Math.sign(left.prerelease.length - right.prerelease.length);
}

type ViewHandlers = {
  onData: (data: string) => void;
  onSnapshot?: (snapshot: TerminalSnapshot) => void;
  onExit?: (exitCode: number, signal: number | null, exitStatusUnknown?: boolean) => void;
  onInputFailure?: (ending?: boolean) => void;
  onGap?: () => void;
  onShell?: (event: DaemonShellEvent) => void;
  /** The connection to the daemon running the terminal dropped; the attachment is gone. */
  onDisconnect?: (reason?: TerminalDisconnectReason) => void;
};

type AttachedMarker = Extract<DaemonEvent, { event: "attached" }>;
type AttachResult = DaemonClientRequestMap["attach"]["response"] & { identity?: TerminalPin; detach: () => Promise<void> };
type RebindOutcome = "live" | "exited" | "detached" | "failed";

/** One view of a terminal: events are held until it has its snapshot and found its marker. */
type View = {
  terminal?: TerminalPin;
  handlers: ViewHandlers;
  held: DaemonEvent[] | null;
  heldChars: number;
  heldOverflow?: boolean;
  paused?: boolean;
  marker?: AttachedMarker;
  settleMarker: (marker?: AttachedMarker) => void;
  atCut?: () => void;
  lastSeq?: bigint;
  gapped: boolean;
  ended?: boolean;
  replied?: boolean;
  expectsMarker?: boolean;
  rebind?: (target: Connected) => Promise<RebindOutcome>;
};

/** This client's subscription to one terminal in one daemon, shared by its views. */
type Subscription = {
  key: string;
  id: string;
  connected: Connected;
  views: Map<string, View>;
  lastStreamSeq?: bigint;
  outputPause?: { paused: boolean; view?: View };
  off: () => void;
};

function deliver(view: View, event: DaemonEvent): void {
  if (view.ended) return;
  if (event.event === "exit" && event.terminal && view.terminal && !sameTerminal(view.terminal, event.terminal)) return;
  if (event.streamSeq !== undefined) {
    if (view.lastSeq !== undefined && event.streamSeq <= view.lastSeq) return;
    view.lastSeq = event.streamSeq;
  }
  const { handlers } = view;
  if (event.event === "exit") {
    view.ended = true;
    if (event.exitStatusUnknown) callDaemonListener(handlers.onExit, event.exitCode, event.signal, true);
    else callDaemonListener(handlers.onExit, event.exitCode, event.signal);
  } else if (!view.gapped) {
    if (event.event === "data") callDaemonListener(handlers.onData, event.data);
    else if (event.event === "shell") callDaemonListener(handlers.onShell, event.shell);
    else if (event.event === "dataGap") {
      view.gapped = true;
      callDaemonListener(handlers.onGap);
    }
  }
}

function barrierFor(marker: AttachedMarker | undefined, reply: Partial<AttachBarrier>): AttachBarrier {
  if (!marker || !reply.attachmentId || marker.attachmentId !== reply.attachmentId ||
      !Number.isSafeInteger(reply.generation) || reply.generation! < 0 ||
      !Number.isSafeInteger(reply.snapshotSeq) || reply.snapshotSeq! < 0 ||
      marker.generation !== reply.generation || marker.snapshotSeq !== reply.snapshotSeq) {
    throw new DaemonConnectionError("Attach barrier does not match the daemon snapshot", true);
  }
  return { attachmentId: marker.attachmentId, generation: reply.generation!, snapshotSeq: reply.snapshotSeq! };
}

const ADOPT_ATTEMPTS = 5;
const ADOPT_RETRY_MS = 200;
// Orca's respawn throttle: a daemon that keeps dying must not be relaunched in a tight loop.
const MAX_LAUNCHES_PER_WINDOW = 3;
const LAUNCH_WINDOW_MS = 60_000;
const DISCOVERY_REFRESH_MS = 10_000;
const MAX_HELD_CHARS = 8 * 1024 * 1024;
const DIAGNOSTIC_PING_TIMEOUT_MS = 2_000;
const LIST_CONCURRENCY = 6;

type DiscoveryResult = { probes: EndpointProbe[]; complete: boolean };
type ConnectedTerminalListing = {
  revision: number;
  invalidations: Map<string, number>;
  endpoints: Connected[];
  answered: boolean;
  failed: Set<Connected>;
  copies: Map<string, { terminal: TerminalInfo; connected: Connected }[]>;
};

async function mapBounded<T, R>(values: readonly T[], limit: number, read: (value: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, values.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= values.length) return;
      results[index] = await read(values[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

export class DaemonManager {
  private readonly daemons = new Map<string, Connected>();
  private readonly owners = new Map<string, Connected>();
  private readonly eventListeners = new Set<(event: DaemonEvent, daemonVersion: string) => void>();
  private readonly launches: number[] = [];
  private readonly reconnectListeners = new Set<() => void>();
  private readonly subscriptions = new Map<string, Subscription>();
  private own: Connected | null = null;
  private readonly unreachable = new Set<Connected>();
  private readonly engine: DaemonEngine;
  private newSessionTargetEngine: DaemonEngine;
  private routingBlock: { endpoint: Connected; reason: NonNullable<TerminalDaemonDiagnostic["routingBlock"]> } | null = null;
  private readonly connecting = new Map<string, Promise<Connected | null>>();
  private probing: { initial: boolean; promise: Promise<EndpointProbe[]> } | null = null;
  private adoptionLooked = false;
  private ensuring: { engine: DaemonEngine; promise: Promise<Connected> } | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private stopped = false;
  /**
   * Other daemons are looked for with the first use of this build's daemon, then again every
   * discoveryRefreshMs (on the next use, and from a timer): a daemon may start later, or its
   * connection may have dropped while it still runs.
   */
  private discovery: Promise<void> | null = null;
  private discovering = false;
  private discoveredAt = 0;
  private discoveryResult: DiscoveryResult | null = null;
  private discoveryTimer: ReturnType<typeof setInterval> | null = null;
  private readonly orphanTimers = new Set<ReturnType<typeof setTimeout>>();
  /** A caller may stop waiting for a census without cancelling another caller's list request. */
  private terminalListing: Promise<ConnectedTerminalListing> | null = null;
  // Keep a tombstone after close. The same socket can host another shell
  // under the same id before an older info/list RPC completes.
  private terminalRevision = 0;
  private readonly lifecycleRevision = new Map<string, number>();
  private readonly latestInfo = new WeakMap<TerminalPin, TerminalInfo>();
  private handoverEpoch = 0;
  private readonly movingSources = new Set<Connected>();
  // Input safety lives for the PTY, independently of transient output views.
  private readonly inputWatchers = new Map<string, Set<NonNullable<ViewHandlers["onInputFailure"]>>>();
  private readonly interruptions = new Map<string, {
    terminal: TerminalPin; notified: boolean; origin?: Connected; notificationId?: string;
  }>();

  constructor(private readonly options: DaemonManagerOptions) {
    this.engine = options.engine ?? "node";
    this.newSessionTargetEngine = options.newSessionTargetEngine ?? this.engine;
  }

  setNewSessionTargetEngine(engine: DaemonEngine): void {
    this.newSessionTargetEngine = engine;
    this.routingBlock = null;
  }

  private resolveEngine(requested: DaemonEngine): DaemonEngine {
    return this.options.endpoints?.forcedEngine?.() ?? requested;
  }

  private get targetEngine(): DaemonEngine {
    return this.resolveEngine(this.newSessionTargetEngine);
  }

  /** The paths of the daemon in use: this build's, or an adopted daemon of another build. */
  get ownPaths(): DaemonEndpointPaths {
    return this.own?.paths ?? this.buildPaths;
  }

  /** This build's own daemon on this Mac. */
  private get buildPaths(): DaemonEndpointPaths {
    return daemonEndpointPaths(this.options.runtimeDir, this.options.daemonVersion);
  }

  /** Connect to (or start) this build's daemon and to older daemons that still hold terminals. */
  async start(): Promise<void> {
    this.stopped = false;
    await this.ready();
  }

  /** This build's daemon, started if needed, with periodic discovery and orphan recovery. */
  private async ready(): Promise<DiscoveryResult | undefined> {
    await this.ensureOwn();
    const wasDiscovering = this.discovering;
    const refresh = this.refreshDiscovery();
    await refresh.promise;
    this.startDiscoveryTimer();
    return (wasDiscovering || refresh.started) ? this.discoveryResult ?? undefined : undefined;
  }

  private refreshDiscovery(): { promise: Promise<void>; started: boolean } {
    const stale = Date.now() - this.discoveredAt >= (this.options.discoveryRefreshMs ?? DISCOVERY_REFRESH_MS);
    if (!this.discovery || (stale && !this.discovering)) {
      this.discovering = true;
      this.discovery = this.discoverOthers().finally(() => {
        this.discovering = false;
        this.discoveredAt = Date.now();
      });
      return { promise: this.discovery, started: true };
    }
    return { promise: this.discovery, started: false };
  }

  private startDiscoveryTimer(): void {
    if (this.discoveryTimer || this.stopped) return;
    this.discoveryTimer = setInterval(() => {
      if (!this.stopped) void this.refreshDiscovery().promise.catch(() => undefined);
    }, this.options.discoveryRefreshMs ?? DISCOVERY_REFRESH_MS);
    this.discoveryTimer.unref?.();
  }

  /**
   * Ask this build's daemon to cold-restore terminals whose daemon is gone: another version's
   * daemon that died while this one runs leaves them in the shared history, and they would
   * otherwise wait for this daemon's next start.
   */
  private async restoreOrphans(): Promise<void> {
    const own = this.own;
    if (!own?.client.connected || own.acceptingTerminals === false) return;
    // An adopted daemon of an older build may take a running daemon for dead and start its
    // terminals a second time: only one that restores proven-dead terminals alone is asked.
    if (!own.client.daemon?.capabilities?.includes(OWNER_PROOF_CAPABILITY)) return;
    try {
      const revision = this.terminalRevision;
      const { restored } = await own.client.request("restoreOrphans");
      await mapBounded(restored, LIST_CONCURRENCY, async (id) => {
        if (this.owners.get(id)?.moving) return;
        const previous = this.owners.get(id);
        const info = await own.client.request("info", { id }).catch(() => undefined);
        if (info?.id === id && this.revision(id) <= revision && own.client.connected && this.owners.get(id) === previous && !previous?.moving) {
          this.remember(own, info);
        }
      });
    } catch {
      // An older daemon of this build without the request, or the daemon is going.
    }
  }

  private scheduleOrphanRestore(): void {
    for (const delay of this.options.orphanRestoreDelaysMs ?? [300, 1_500, 5_000]) {
      const timer = setTimeout(() => {
        this.orphanTimers.delete(timer);
        // Also find the daemon again in case only the connection dropped.
        this.discoveredAt = 0;
        void this.refreshDiscovery().promise.catch(() => undefined);
      }, delay);
      timer.unref?.();
      this.orphanTimers.add(timer);
    }
  }

  onEvent(listener: (event: DaemonEvent, daemonVersion: string) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** This build's daemon is back after a drop (attachments are gone: attach again). */
  onReconnected(listener: () => void): () => void {
    this.reconnectListeners.add(listener);
    return () => this.reconnectListeners.delete(listener);
  }

  /**
   * Snapshot then live output for one view of a terminal. Any number of views (the desktop's and
   * the phone's TerminalManager, a view redrawing after a gap) may show one terminal: they share
   * this client's one subscription in the daemon, each attach takes its own snapshot, and each
   * view's live output is what follows its snapshot in the stream (the daemon's `attached`
   * marker), so nothing is lost or shown twice. Detaching a view ends only that view; the daemon
   * subscription goes with the last one. `onGap`: output was dropped for a stalled reader; take
   * a new snapshot.
   */
  async attach(id: string, handlers: ViewHandlers, scrollbackRows?: number, pin?: TerminalPin): Promise<AttachResult> {
    const observer = screenAttachmentObserver.getStore();
    const initial = await this.pinTerminal(id, pin);
    let connected = this.currentOwner(initial);
    this.checkInput(initial, handlers.onInputFailure);
    // The authoritative daemon keeps earlier rows at this cut for screenHistoryPage.
    // A legacy daemon must still seed the whole local mirror or those rows would be lost.
    const options = {
      scrollbackRows,
      layered: scrollbackRows === undefined && connected.client.authoritativeScreen &&
        process.env.MOSHI_DISABLE_LAYERED_RESTORE !== "1",
    };
    if (!observer && !connected.identity.capabilities?.includes(HANDOVER_CAPABILITY)) {
      return this.attachTo(connected, id, handlers, { ...options, expected: initial });
    }

    // Keep the old subscription through recovery so an exit racing the new attach can still
    // reach the PTY. If the new cut succeeds, it gets its own ordered stream exit.
    let current: AttachResult;
    let closed: "detached" | "failed" | undefined;
    let recovering = false;
    let recoverGeneration = 0;
    let exitDuringRecovery: [number, number | null, boolean?] | undefined;
    let expected = initial;
    const close = async (outcome: "detached" | "failed"): Promise<void> => {
      if (closed) return;
      closed = outcome;
      await current?.detach();
    };
    const onExit = (code: number, signal: number | null, unknown?: boolean): void => {
      if (closed) return;
      if (recovering) exitDuringRecovery = [code, signal, unknown];
      else if (unknown) callDaemonListener(handlers.onExit, code, signal, true);
      else callDaemonListener(handlers.onExit, code, signal);
    };
    const onDisconnect = (reason: TerminalDisconnectReason = "daemon-disconnected"): void => {
      if (closed) return;
      callDaemonListener(close, "failed");
      callDaemonListener(handlers.onDisconnect, reason);
    };
    const recover = async (target?: Connected): Promise<RebindOutcome> => {
      // A gap arriving during a cut is covered by the new snapshot. Only
      // request a separate snapshot on the old endpoint after a rollback.
      if (!target && connected.moving) {
        const original = connected;
        await original.moving;
        if (original !== connected) return "detached";
      }
      if (closed) return closed;
      if (!target && recovering) return "detached";
      // A target cut supersedes an old dataGap request, even if that
      // request is still waiting for its source stream marker.
      const generation = ++recoverGeneration;
      if (target) {
        connected = target;
        exitDuringRecovery = undefined;
      }
      const endpoint = connected;
      recovering = true;
      try {
        const next = await attach(!!target);
        if (closed || generation !== recoverGeneration) {
          await next.result.detach();
          return closed ?? "detached";
        }
        const previous = current;
        current = next.result;
        callDaemonListener(previous.detach);
        observer?.(next.screenAttachment);
        if (handlers.onSnapshot) callDaemonListener(handlers.onSnapshot, next.result.snapshot);
        else callDaemonListener(handlers.onData, "\x1bc" + snapshotText(next.result.snapshot));
        return next.result.exited ? "exited" : "live";
      } catch {
        if (!target && endpoint.moving) await endpoint.moving.catch(() => {});
        if (closed || generation !== recoverGeneration) return closed ?? "detached";
        if (exitDuringRecovery) {
          callDaemonListener(handlers.onExit, ...exitDuringRecovery);
          return "exited";
        }
        onDisconnect();
        return "failed";
      } finally {
        if (generation === recoverGeneration) {
          recovering = false;
          exitDuringRecovery = undefined;
        }
      }
    };
    const attach = async (rebinding = false) => {
      const listeners = new Set<(event: DaemonShellEvent) => void>();
      const endpoint = connected;
      const generation = recoverGeneration;
      const active = () => !closed && connected === endpoint;
      const isCurrent = () => active() && generation === recoverGeneration;
      const result = await this.attachTo(endpoint, id, {
        onData: (data) => { if (active()) handlers.onData(data); },
        onExit: (...args) => { if (active()) onExit(...args); },
        onDisconnect: (reason) => { if (active()) onDisconnect(reason); },
        onInputFailure: handlers.onInputFailure,
        onGap: observer ? () => { if (active()) void recover(); } : handlers.onGap,
        onShell: observer ? (event) => { if (active()) for (const listener of listeners) callDaemonListener(listener, event); } : handlers.onShell,
      }, { ...options, rebind: recover, rebinding, expected, isCurrent });
      if (isCurrent() && expected.pid === 0 && result.identity) expected = result.identity;
      const screenAttachment: ScreenAttachment = { snapshot: result.snapshot, screen: result.screen };
      if (result.screen && result.barrier && endpoint.client.authoritativeScreen) {
        screenAttachment.authority = this.authorityScreen(endpoint, id, (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        }, result.setOutputPaused, expected);
      }
      return { result, screenAttachment };
    };
    const joined = await attach();
    current = joined.result;
    observer?.(joined.screenAttachment);
    return { ...current, detach: () => close("detached") };
  }

  private async attachTo(
    connected: Connected,
    id: string,
    handlers: ViewHandlers,
    options: { scrollbackRows?: number; layered?: boolean; atCut?: () => void; rebind?: View["rebind"]; rebinding?: boolean; expected: TerminalPin; isCurrent?: () => boolean },
  ): Promise<AttachResult & { barrier?: AttachBarrier; setOutputPaused?: AuthorityScreen["setOutputPaused"] }> {
    const subscription = this.subscriptionFor(connected, id);
    const viewId = randomUUID();
    let settleMarker!: View["settleMarker"];
    const waitMarker = new Promise<AttachedMarker | undefined>((resolve) => { settleMarker = resolve; });
    const view: View = { terminal: options.expected, handlers, held: [], heldChars: 0, settleMarker, atCut: options.atCut, rebind: options.rebind, gapped: false };
    // Another attach (including a viewport cut) can resume the shared stream.
    if (subscription.outputPause) subscription.outputPause.view = undefined;
    subscription.views.set(viewId, view);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { client } = connected;
      const sequenced = client.binaryStream || client.authoritativeScreen;
      const attached = await client.request("attach", {
        id,
        attachmentId: viewId,
        ...wirePin(connected, options.expected),
        ...(options.scrollbackRows !== undefined ? { scrollbackRows: options.scrollbackRows } : {}),
        ...(options.layered ? { screenViewport: true } : {}),
      });
      if (options.isCurrent && !options.isCurrent()) throw staleTerminal();
      const actual = pinOf(connected, attached.info);
      if (!actual || actual.pid <= 1 || !matchesPin(options.expected, actual)) throw staleTerminal();
      view.terminal = actual;
      let barrier: AttachBarrier | undefined;
      view.expectsMarker = sequenced || attached.attachmentId === viewId;
      if (sequenced) {
        timer = setTimeout(() => {
          if (options.isCurrent && !options.isCurrent()) return view.settleMarker();
          if (connected.paths.transport?.route === "uplink") client.checkHealth();
          else client.transportStalled("attach-marker-timeout");
          view.settleMarker();
        }, 30_000);
        const marker = await waitMarker;
        if (!marker) throw new DaemonConnectionError("Daemon attach marker was lost", true);
        barrier = barrierFor(marker, attached);
      }
      if ((options.isCurrent && !options.isCurrent()) || !client.connected || subscription.views.get(viewId) !== view) {
        throw new DaemonConnectionError("Daemon connection lost during attach", true);
      }
      if (!attached.exited) {
        const cached = connected.terminals.get(id);
        if (cached && !matchesPin(cached, actual)) throw staleTerminal();
        if (!options.rebinding && this.owners.get(id) !== connected) throw staleTerminal();
        this.cachePin(connected, actual, attached.info, cached);
        this.checkInput(actual, handlers.onInputFailure);
      }
      if (barrier && client.binaryStream) view.lastSeq = BigInt(barrier.snapshotSeq);
      // Resolve the snapshot first. The PTY commits it before held data or exit can be delivered.
      setImmediate(() => {
        view.replied = true;
        if (subscription.views.get(viewId) === view) this.goLive(view);
      });
      // A successful attach also resumes the shared stream at the cut.
      subscription.outputPause = undefined;
      const setOutputPaused = client.daemon?.capabilities?.includes("terminal.pause-output.v1")
        ? (paused: boolean) => {
          if (subscription.views.get(viewId) !== view) return;
          view.paused = paused;
          return this.updateOutputPause(subscription, view);
        } : undefined;
      return { ...attached, identity: actual, barrier, setOutputPaused, detach: () => this.releaseView(subscription, viewId) };
    } catch (error) {
      await this.releaseView(subscription, viewId);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private authorityScreen(
    connected: Connected,
    id: string,
    onShellEvent: AuthorityScreen["onShellEvent"],
    setOutputPaused: AuthorityScreen["setOutputPaused"] | undefined,
    expected: TerminalPin,
  ): AuthorityScreen {
    const { client } = connected;
    const epoch = client.connectionEpoch;
    // Only turn an expired continuation into a partial result when this
    // authority actually returned the preceding page on this connection.
    const continuations = new Map<string, { snapshotId: string; startLine: number }>();
    const current = () => client.connected && client.connectionEpoch === epoch &&
      this.owners.get(id) === connected && matchesPin(expected, connected.terminals.get(id));
    const readWhileCurrent = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
      if (!current()) return;
      try {
        const result = await read();
        if (current()) return result;
      } catch (error) {
        if (current()) throw error;
      }
    };
    return {
      setOutputPaused,
      captureViewport: (layered, atCut, scrollbackRows) => readWhileCurrent(async () => {
        this.checkInput(expected);
        const view = await this.attachTo(connected, id, { onData: () => undefined }, { layered, atCut, scrollbackRows, expected });
        await view.detach();
        return view;
      }),
      readScreenText: (historyLines) => readWhileCurrent(async () =>
        (await client.request("screenText", { id, historyLines, ...wirePin(connected, expected) })).text),
      getModes: () => readWhileCurrent(() => client.request("screenModes", { id, ...wirePin(connected, expected) })),
      onShellEvent,
      readHistoryPage: async (request) => {
        const { snapshotId, cursor } = request;
        const page = await readWhileCurrent(() => client.request("screenHistoryPage", { id, ...request, ...wirePin(connected, expected) }));
        if (!page) return staleHistoryPage(snapshotId);
        if (page.staleSnapshot) {
          const previous = cursor && continuations.get(cursor);
          if (!previous || previous.snapshotId !== snapshotId) return page;
          // The live buffer may have advanced since the last full page.
          return { snapshotId, startLine: previous.startLine, lines: [], nextCursor: null, done: true, truncated: true };
        }
        if (page.nextCursor) {
          // Older daemons return a short page with a dangling cursor when
          // the oldest rows were evicted. A byte-limited page can also be
          // short, so probe one row before declaring the prefix lost.
          if (page.lines.length < Math.min(request.lines, 5_000)) {
            const older = await readWhileCurrent(() => client.request("screenHistoryPage", {
              id, snapshotId, cursor: page.nextCursor!, lines: 1, ...wirePin(connected, expected),
            }));
            if (!older) return staleHistoryPage(snapshotId);
            if (older.staleSnapshot) return { ...page, nextCursor: null, done: true, truncated: true };
          }
          continuations.set(page.nextCursor, { snapshotId, startLine: page.startLine });
          if (continuations.size > 32) continuations.delete(continuations.keys().next().value!);
        }
        return page;
      },
    };
  }

  private subscriptionFor(connected: Connected, id: string): Subscription {
    const key = `${connected.paths.name}\u0000${id}`;
    const current = this.subscriptions.get(key);
    if (current && current.connected === connected) return current;
    const subscription: Subscription = { key, id, connected, views: new Map(), off: () => undefined };
    const offEvents = connected.client.onSessionEvent(id, (event) => {
      // Includes ordered barriers and controls, even when a parked view skips
      // delivery below. An event racing either RPC invalidates the comparison.
      subscription.lastStreamSeq = event.streamSeq;
      if (subscription.outputPause?.view) subscription.outputPause.view = undefined;
      if (event.event === "attached") {
        const view = subscription.views.get(event.attachmentId);
        if (view && !view.marker) {
          // NDJSON carries a sequence only on the marker. The first
          // unsequenced event after it makes the received position unknown.
          if (event.streamSeq === undefined && Number.isSafeInteger(event.snapshotSeq)) {
            subscription.lastStreamSeq = BigInt(event.snapshotSeq!);
          }
          view.marker = event;
          // On this stream all pre-cut bytes have now reached the existing views.
          view.held = [];
          view.heldChars = 0;
          view.heldOverflow = false;
          callDaemonListener(view.atCut);
          view.settleMarker(event);
          this.goLive(view);
        }
        return;
      }
      if (event.event !== "data" && event.event !== "dataGap" && event.event !== "exit" && event.event !== "shell") return;
      for (const view of subscription.views.values()) {
        if (view.atCut || (view.paused && event.event !== "exit")) continue;
        if (event.event === "shell" && !view.handlers.onShell) continue;
        if (!view.held) {
          deliver(view, event);
          continue;
        }
        if (view.heldOverflow) {
          if (event.event === "exit" && view.held.length === 1) view.held.push(event);
          continue;
        }
        view.heldChars += event.event === "data" ? event.data.length : event.event === "shell" && event.shell.kind === "cwd"
          ? event.shell.path.length + 64 : 64;
        if (view.heldChars > MAX_HELD_CHARS) {
          // A later marker covers this loss if the overflow was before the cut.
          const exit = event.event === "exit" ? event : view.held.find((held) => held.event === "exit");
          view.held = [{ type: "event", event: "dataGap", sessionId: id }];
          if (exit) view.held.push(exit);
          view.heldOverflow = true;
          continue;
        }
        view.held.push(event);
      }
    });
    const offDisconnect = connected.client.onDisconnected((error) => {
      const reason = error?.stalled ? "rpc-timeout"
        : connected.paths.transport?.signal?.aborted ? "route-changed" : "daemon-disconnected";
      const disconnected = () => {
        // An exporting daemon may retire before the import reply arrives.
        const views = [...subscription.views.values()];
        subscription.off();
        for (const view of views) callDaemonListener(view.handlers.onDisconnect, reason);
      };
      if (connected.moving) void connected.moving.then(disconnected, disconnected);
      else disconnected();
    });
    subscription.off = () => {
      offEvents();
      offDisconnect();
      for (const view of subscription.views.values()) view.settleMarker();
      subscription.views.clear();
      if (this.subscriptions.get(key) === subscription) this.subscriptions.delete(key);
    };
    this.subscriptions.set(key, subscription);
    return subscription;
  }

  private goLive(view: View): void {
    if (!view.held || !view.replied || (view.expectsMarker && !view.marker)) return;
    const events = view.held;
    view.held = null;
    const gap = events.findIndex((event) => event.event === "dataGap" &&
      (event.streamSeq === undefined || view.lastSeq === undefined || event.streamSeq > view.lastSeq));
    for (const event of gap === -1 ? events : events.slice(gap)) deliver(view, event);
  }

  private async updateOutputPause(subscription: Subscription, view?: View): Promise<OutputPauseState | undefined> {
    const { client } = subscription.connected;
    if (!client.connected || !client.daemon?.capabilities?.includes("terminal.pause-output.v1")) return;
    // A phone, another desktop, or an in-progress cut still needs this stream.
    const paused = [...subscription.views.values()].every((view) => view.paused);
    const previous = subscription.outputPause;
    if (paused === Boolean(previous?.paused)) return;
    const change = {
      paused,
      view: subscription.views.size === 1 && (paused || previous?.view === view) ? view : undefined,
    };
    subscription.outputPause = change;
    const received = subscription.lastStreamSeq;
    try {
      const payload = { id: subscription.id, pauseOutput: paused, ...wirePin(subscription.connected, subscription.views.values().next().value?.terminal) };
      const reply = await client.request("detach", payload);
      if (subscription.outputPause !== change || !change.view || change.view.ended || change.view.gapped ||
          change.view.held?.length || this.subscriptions.get(subscription.key) !== subscription ||
          reply?.detached !== false || !Number.isSafeInteger(reply.streamSeq)) return;
      // The control reply can overtake PTY data, and pause clears unsent data
      // from the daemon queue. Equal RPC replies alone cannot cover that gap.
      if (paused && (typeof received !== "bigint" || Number(received) !== reply.streamSeq)) return;
      return reply;
    } catch {
      // A failed pause may have taken effect. Always send the matching resume,
      // and never let a late failure undo a newer transition or attach.
      if (subscription.outputPause === change) subscription.outputPause = { paused: true };
    }
  }

  /** Ends one view; the daemon subscription goes with the terminal's last view. */
  private async releaseView(subscription: Subscription, viewId: string): Promise<void> {
    const terminal = subscription.views.get(viewId)?.terminal;
    if (!subscription.views.delete(viewId)) return;
    if (subscription.views.size > 0) {
      void this.updateOutputPause(subscription);
      return;
    }
    subscription.off();
    const { client } = subscription.connected;
    const cached = subscription.connected.terminals.get(subscription.id);
    if (client.connected && terminal && (!cached || matchesPin(terminal, cached))) {
      await client.request("detach", { id: subscription.id, ...wirePin(subscription.connected, terminal) }).catch(() => undefined);
    }
  }

  /** Restart this manager's host/profile only, preserving restorable terminal history. */
  async restart(): Promise<void> {
    await this.connectOthers(false).catch(() => undefined);
    this.stopped = true; // A deliberate shutdown must not race the normal reconnect loop.
    let results: PromiseSettledResult<void>[];
    try {
      results = await Promise.allSettled([...this.daemons.values()].map(async ({ client }) => {
        let off: (() => void) | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const disconnected = new Promise<void>((resolve, reject) => {
          off = client.onDisconnected(() => resolve());
          timer = setTimeout(() => reject(new Error("Daemon did not stop")), 10_000);
        });
        // Attach a rejection handler before shutdown, which can itself take time or fail.
        void disconnected.catch(() => undefined);
        try {
          await client.request("shutdown", { killTerminals: false });
          if (client.connected) await disconnected;
        } finally { off?.(); if (timer) clearTimeout(timer); }
      }));
    } finally {
      this.stop();
    }
    await this.start();
    for (const listener of this.reconnectListeners) callDaemonListener(listener);
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }

  /** Stop every connected daemon; with killTerminals their terminals end too (else restorable). */
  async shutdownDaemons(options: { killTerminals: boolean }): Promise<void> {
    this.stopped = true;
    await Promise.all(
      [...this.daemons.values()].map(({ client }) =>
        client.request("shutdown", { killTerminals: options.killTerminals }).catch(() => undefined),
      ),
    );
    this.stop();
  }

  /** Leave every daemon running; only Moshi's connections close. */
  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    for (const { client } of this.daemons.values()) client.disconnect();
    this.daemons.clear();
    this.owners.clear();
    for (const source of this.movingSources) source.peerDecision?.();
    this.interruptions.clear();
    this.inputWatchers.clear();
    this.own = null;
    this.discovery = null;
    this.discoveryResult = null;
    this.discoveredAt = 0;
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    this.discoveryTimer = null;
    for (const timer of this.orphanTimers) clearTimeout(timer);
    this.orphanTimers.clear();
    this.unreachable.clear();
    this.routingBlock = null;
    this.adoptionLooked = false;
    this.options.endpoints?.close();
  }

  /** Every daemon's terminals, each id once (see chooseCopy), with the daemon that runs it. */
  async listTerminals(options: { target?: string; signal?: AbortSignal; snapshot?: boolean } = {}): Promise<ManagedTerminal[]> {
    const { signal, target } = options;
    signal?.throwIfAborted();
    let complete = true;
    // The periodic census owns discovery. A sidebar tick only needs the active
    // connections, and must not wait for SSH cleanup or another cold deployment.
    if (!options.snapshot || !this.own?.client.connected) {
      const discovered = await waitWithSignal(this.ready(), signal).catch(() => undefined);
      signal?.throwIfAborted();
      if (discovered) {
        complete = discovered.complete && !discovered.probes.some(({ connected, provenDead }) => !connected && !provenDead);
      } else {
        try {
          const probes = await waitWithSignal(this.connectOthers(false), signal);
          if (probes.some(({ connected, provenDead }) => !connected && !provenDead)) complete = false;
        } catch {
          signal?.throwIfAborted();
          complete = false;
        }
      }
    }
    return this.listConnectedTerminals({ complete, signal, target });
  }

  /** Probe only existing pairs. Concurrent network events share the client's check. */
  checkHealth(): void {
    for (const { client } of this.daemons.values()) client.checkHealth();
    if (this.reconnectTimer) this.scheduleReconnect(0);
  }

  /** A positive match can skip SSH discovery. Only a full census can establish absence. */
  async connectedTerminal(target: string): Promise<ManagedTerminal | undefined> {
    if (this.owners.has(target)) {
      if (!this.owners.get(target)?.client.connected) return;
      try {
        const info = await this.request("info", { id: target });
        const owner = this.owners.get(target);
        if (owner?.client.connected) return { ...info, daemonVersion: owner.id.buildId };
      } catch { /* Discovery can retry when the endpoint becomes reachable. */ }
      return;
    }
    if (!this.daemons.size) return;
    const listing = { complete: true };
    const terminals = await this.listConnectedTerminals(listing).catch(() => []);
    const exact = terminals.find(({ id }) => id === target);
    if (exact) return exact;
    if (!listing.complete || this.unreachable.size) return;
    const matches = terminals.filter(({ name }) => name === target);
    if (matches.length === 1) return matches[0];
  }

  private listConnectedSnapshot(): Promise<ConnectedTerminalListing> {
    if (this.terminalListing) return this.terminalListing;
    const revision = this.terminalRevision;
    // Only IDs retired by this census need a newer baseline than the start revision.
    const invalidations = new Map<string, number>();
    const connected = [...this.daemons.values()];
    const result = (async (): Promise<ConnectedTerminalListing> => {
      const rows = await mapBounded(connected, LIST_CONCURRENCY, async (endpoint) => {
        try {
          const remote = this.options.endpoints && !this.options.endpoints.local;
          const terminals = await endpoint.client.request("list", undefined, {
            timeoutMs: remote && endpoint.paths.transport?.route !== "uplink" ? 6_000 : undefined,
            timeoutPolicy: "verify-transport",
            // Other endpoints may still be listing when this socket drains.
            onListReply: verifiesTerminalIdentity(endpoint.identity) ? undefined : (rows) => {
              for (const info of rows) this.invalidateReplacedTerminal(endpoint, info, revision, invalidations);
            },
          });
          return { endpoint, terminals } as const;
        } catch (error) {
          return { endpoint, error } as const;
        }
      });
      const failed = new Set<Connected>();
      const copies = new Map<string, { terminal: TerminalInfo; connected: Connected }[]>();
      let answered = false;
      // Assemble in daemon insertion order even though the RPCs completed concurrently. This
      // keeps duplicate-owner selection and the resulting terminal order deterministic.
      for (const row of rows) {
        if ("error" in row || !row.endpoint.client.connected) {
          failed.add(row.endpoint);
          continue;
        }
        answered = true;
        for (const terminal of row.terminals) {
          const found = copies.get(terminal.id);
          if (found) found.push({ terminal, connected: row.endpoint });
          else copies.set(terminal.id, [{ terminal, connected: row.endpoint }]);
        }
      }
      return { revision, invalidations, endpoints: connected, answered, failed, copies };
    })();
    const shared = result.finally(() => {
      if (this.terminalListing === shared) this.terminalListing = null;
    });
    this.terminalListing = shared;
    return shared;
  }

  private movingDaemons(): Promise<void>[] {
    const endpoints = new Set([...this.owners.values(), ...this.daemons.values(), ...this.movingSources]);
    return [...endpoints].flatMap((owner) => owner.moving ?? []);
  }

  private async listConnectedTerminals(listing?: { complete: boolean; signal?: AbortSignal; target?: string }): Promise<ManagedTerminal[]> {
    // Never expose the partial census between the source and target cuts.
    const moving = this.movingDaemons();
    if (moving.length) {
      await waitWithSignal(Promise.allSettled(moving), listing?.signal);
      return this.listConnectedTerminals(listing);
    }
    const epoch = this.handoverEpoch;
    const snapshot = await waitWithSignal(this.listConnectedSnapshot(), listing?.signal);
    // A list RPC sent to the former owner can complete after the new cut.
    if (epoch !== this.handoverEpoch || this.movingDaemons().length) return this.listConnectedTerminals(listing);
    listing?.signal?.throwIfAborted();
    const { revision, answered, failed, copies } = snapshot;
    // Reconnecting to the same process preserves its terminal pins, but a
    // reply on the old socket cannot restore that socket as an input route.
    if (snapshot.endpoints.some((endpoint) => this.daemons.get(endpoint.paths.name) !== endpoint ||
        (!endpoint.client.connected && !failed.has(endpoint)))) return this.listConnectedTerminals(listing);
    if (listing && failed.size > 0) listing.complete = false;
    const all: ManagedTerminal[] = [];
    // A second daemon can stall the census after the first has answered.
    // Use observations from the intervening lifecycle, never the old row.
    const changed = (id: string) => this.revision(id) > (snapshot.invalidations.get(id) ?? revision);
    const ids = new Set(copies.keys());
    for (const id of this.owners.keys()) if (changed(id)) ids.add(id);
    for (const id of ids) {
      const owner = this.owners.get(id);
      // A slow list can leave a live owner connected. Neither a timeout nor a
      // lost transport authorizes switching the terminal to a duplicate restore.
      if (owner && (failed.has(owner) || this.unreachable.has(owner))) continue;
      const found = copies.get(id);
      if (!found || changed(id)) {
        const latest = owner?.terminals.get(id);
        const info = latest && this.latestInfo.get(latest);
        if (info && owner?.client.connected) all.push({ ...info, daemonVersion: owner.id.buildId });
        else if (owner && listing) listing.complete = false;
        continue;
      }
      const { terminal, connected } = this.chooseCopy(id, found);
      const pin = this.remember(connected, terminal);
      const current = pin && this.latestInfo.get(pin);
      if (pin && !current && pin.pid !== terminal.pid) {
        if (listing) listing.complete = false;
        continue;
      }
      all.push({ ...(current ?? terminal), daemonVersion: this.owners.get(id)?.id.buildId ?? connected.id.buildId });
    }
    // Preserve reachable sessions during a partial outage, but never use an
    // incomplete census as proof that a particular terminal has ended.
    if (listing && (!answered || !listing.complete || this.unreachable.size > 0) &&
        (!all.length || (listing.target && !all.some(({ id, name }) => id === listing.target || name === listing.target)))) {
      throw new DaemonConnectionError("Daemon terminal discovery is incomplete", true);
    }
    return all;
  }

  /**
   * The copy of a terminal two daemons both run: the original, whose restore generation is the
   * lowest (a later generation was restored while it ran). Then the one in use, then the daemon
   * Moshi uses, then the first listed.
   */
  private chooseCopy(
    id: string,
    copies: { terminal: TerminalInfo; connected: Connected }[],
  ): { terminal: TerminalInfo; connected: Connected } {
    if (copies.length === 1) return copies[0];
    const generation = (terminal: TerminalInfo): number => terminal.daemon?.generation ?? Number.POSITIVE_INFINITY;
    const lowest = Math.min(...copies.map(({ terminal }) => generation(terminal)));
    const originals = copies.filter(({ terminal }) => generation(terminal) === lowest);
    const routed = this.owners.get(id);
    return originals.find(({ connected }) => connected === routed)
      ?? originals.find(({ connected }) => connected === this.own)
      ?? originals[0];
  }

  async createTerminal(request: CreateTerminalRequest): Promise<ManagedTerminal> {
    const target = await this.ownForNewTerminal();
    try {
      return await this.createOn(target, request);
    } catch (error) {
      // An explicit rejection is safe to retry. A dropped reply may have created a PTY.
      if (!(error instanceof DaemonRequestError) || error.code !== "ERETIRING") throw error;
      target.acceptingTerminals = false;
      return this.createOn(await this.ownForNewTerminal(), request);
    }
  }

  private async createOn(target: Connected, request: CreateTerminalRequest): Promise<ManagedTerminal> {
    const revision = this.terminalRevision;
    const info = await target.client.request("create", request);
    if (this.revision(info.id) > revision && !sameTerminal(this.terminalIdentity(info.id), pinOf(target, info))) throw staleTerminal();
    this.remember(target, info);
    return { ...info, daemonVersion: target.id.buildId };
  }

  private async ownForNewTerminal(): Promise<Connected> {
    await this.ready();
    for (;;) {
      const requested = this.targetEngine;
      try {
        const target = await this.resolveNewSessionTarget(true);
        if (requested === this.targetEngine) return target;
      } catch (error) {
        if (requested === this.targetEngine) throw error;
      }
    }
  }

  /** Snapshot of the connected daemons. Only ping is used; opening settings never launches one. */
  async listDaemonDiagnostics(): Promise<TerminalDaemonDiagnostic[]> {
    const rows = await Promise.all([...this.daemons.values()].map(async (endpoint) => {
      const state = await endpoint.client.request("ping", undefined, {
        timeoutMs: DIAGNOSTIC_PING_TIMEOUT_MS, timeoutPolicy: "request-only",
      }).catch(() => null);
      if (!state) return null;
      const { engine, buildId: daemonVersion, pid, protocol: protocolVersion } = endpoint.id;
      const routingBlock = this.routingBlock?.endpoint === endpoint
        && this.routingBlock.endpoint.id.engine !== this.targetEngine
        ? this.routingBlock.reason : undefined;
      return {
        engine, daemonVersion, pid, protocolVersion,
        terminals: state.terminals,
        acceptingTerminals: state.acceptingTerminals !== false,
        isCurrentOwn: endpoint === this.own,
        capabilities: [...(endpoint.identity.capabilities ?? [])],
        ...(routingBlock ? { routingBlock } : {}),
      };
    }));
    return rows.filter((row): row is TerminalDaemonDiagnostic => row !== null);
  }

  /** Pin the local incarnation even when the peer predates wire validation. */
  terminalIdentity(id: string): TerminalPin | undefined {
    return this.owners.get(id)?.terminals.get(id);
  }

  private revision(id: string): number {
    return this.lifecycleRevision.get(id) ?? 0;
  }

  private advanceLifecycle(id: string): void {
    this.lifecycleRevision.set(id, ++this.terminalRevision);
  }

  private cachePin(owner: Connected, pin: TerminalPin, info: TerminalInfo, previous?: TerminalPin): void {
    if (previous && !sameTerminal(previous, pin)) {
      this.advanceLifecycle(pin.id);
      // The claim and its published PID represent one input stream. Move
      // any pending rejection forward with that proof of continuity.
      if (previous.pid === 0 && matchesPin(previous, pin)) {
        const key = inputKey(previous);
        const failure = this.interruptions.get(key);
        if (failure) {
          this.interruptions.delete(key);
          this.interruptions.set(inputKey(pin), { ...failure, terminal: pin });
        }
      }
    }
    owner.terminals.set(pin.id, pin);
    this.latestInfo.set(pin, info);
  }

  private cancelLegacyWriters(owner: Connected, id: string): void {
    for (const [writer, sessionId] of owner.inputWriters ?? []) {
      if (sessionId !== id) continue;
      writer.cancelLegacyQueue(id);
      writer.disconnect();
    }
  }

  private cancelLegacyInput(owner: Connected, old: TerminalPin): void {
    this.cancelLegacyWriters(owner, old.id);
    if (owner.client.cancelLegacyQueue(old.id)) this.inputInterrupted(owner, owner, old, true);
  }

  private invalidateReplacedTerminal(owner: Connected, info: TerminalInfo, revision: number, invalidations?: Map<string, number>): void {
    const { id } = info;
    if (!owner.client.connected || this.daemons.get(owner.paths.name) !== owner ||
        this.owners.get(id) !== owner || this.revision(id) > revision) return;
    const old = owner.terminals.get(id);
    if (!old || sameInputStream(old, pinOf(owner, info))) return;
    if (!invalidations) {
      this.remember(owner, info);
      return;
    }
    // A list reply disproves the old route. Only chooseCopy can select its
    // successor. Record our own revision before listeners can advance it again.
    owner.terminals.delete(id);
    this.owners.delete(id);
    this.advanceLifecycle(id);
    invalidations.set(id, this.revision(id));
    this.cancelLegacyInput(owner, old);
    const subscription = this.subscriptions.get(owner.paths.name + "\u0000" + id);
    if (subscription?.connected !== owner) return;
    const views = [...subscription.views.values()];
    subscription.off(); // A later detach must not reach the replacement.
    for (const view of views) if (!view.ended) callDaemonListener(view.handlers.onDisconnect, "daemon-disconnected");
  }

  private remember(owner: Connected, info: TerminalInfo): TerminalPin | undefined {
    const { id } = info;
    const pin = pinOf(owner, info);
    const previous = this.owners.get(id);
    const old = previous?.terminals.get(id);
    // A pending preview cannot supersede a published PID for the same claim.
    if (old && old.pid > 0 && info.pid === 0 && hasLineage(old) &&
        info.daemon?.lineageId === old.lineageId && info.daemon.generation === old.generation) return old;
    if (previous && old && !verifiesTerminalIdentity(previous.identity) &&
        (previous !== owner || !sameInputStream(old, pin))) this.cancelLegacyInput(previous, old);
    if (pin) this.cachePin(owner, pin, info, old);
    else {
      if (old) this.advanceLifecycle(id);
      owner.terminals.delete(id);
    }
    this.owners.set(id, owner);
    if (old && matchesPin(old, pin)) return pin;
    // A replacement can become visible before the old stream delivers exit.
    for (const subscription of this.subscriptions.values()) {
      if (subscription.id !== id) continue;
      for (const view of [...subscription.views.values()]) {
        if (view.ended || !view.terminal || matchesPin(view.terminal, pin)) continue;
        view.ended = true;
        view.settleMarker();
        callDaemonListener(view.handlers.onDisconnect, "daemon-disconnected");
      }
    }
    return pin;
  }

  private currentOwner(pin: TerminalPin): Connected {
    const owner = this.owners.get(pin.id);
    if (!owner?.client.connected || !matchesPin(pin, owner.terminals.get(pin.id))) throw staleTerminal();
    if (!hasLineage(pin) && (pin.clientId !== owner.client.clientId ||
        pin.connectionEpoch !== owner.client.connectionEpoch)) throw staleTerminal();
    return owner;
  }

  private async readPin(owner: Connected, id: string, pin?: TerminalPin): Promise<TerminalPin> {
    // Never use rediscovery to fill a known owner's empty cache. A pending
    // reconnect can publish a new shell with this id while info is in flight.
    if (!owner.client.connected || owner.transferred) throw staleTerminal();
    const { client } = owner;
    const epoch = client.connectionEpoch;
    const revision = this.revision(id);
    const info = await client.request("info", { id, ...(pin && wirePin(owner, pin)) }).catch(() => undefined);
    if (info?.id !== id || this.revision(id) !== revision) throw staleTerminal();
    const current = pinOf(owner, info);
    const known = owner.terminals.get(id);
    if (!current || owner.client !== client || !client.connected || client.connectionEpoch !== epoch ||
        this.owners.get(id) !== owner || owner.transferred || (known && !matchesPin(known, current)) ||
        (pin && !matchesPin(pin, current))) throw staleTerminal();
    this.remember(owner, info);
    return current;
  }

  pinKnownTerminal(id: string): Promise<TerminalPin> | undefined {
    if (this.owners.has(id)) return this.pinTerminal(id);
  }

  /** Synchronously capture the original route before the first lookup or wait. */
  async pinTerminal(id: string, expected?: TerminalPin): Promise<TerminalPin> {
    if (expected && expected.id !== id) throw staleTerminal();
    const revision = this.revision(id);
    const original = this.owners.get(id);
    if (expected && !original && revision > 0) throw staleTerminal();
    let pin = expected ?? original?.terminals.get(id);
    if (original && !original.terminals.has(id)) pin = await this.readPin(original, id, pin);
    const owner = await this.ownerOf(id).catch((error) => {
      if (this.revision(id) !== revision) throw staleTerminal();
      throw error;
    });
    if (this.revision(id) !== revision) throw staleTerminal();
    const current = owner.terminals.get(id) ?? await this.readPin(owner, id, pin);
    if (this.revision(id) !== revision || (pin && !matchesPin(pin, current))) throw staleTerminal();
    this.currentOwner(current);
    return current;
  }

  /** Only a new PTY opened after the previous views saw the failure can reset input. */
  async preparePty(id: string): Promise<TerminalPin> {
    const pin = await this.pinTerminal(id);
    const key = inputKey(pin);
    const failure = this.interruptions.get(key);
    if (failure) {
      if (!failure.notified || this.inputWatchers.has(key)) {
        failure.notified = true;
        throw this.interruptedError();
      }
      const owner = this.currentOwner(pin);
      if (failure.origin === owner && failure.notificationId &&
          owner.identity.capabilities?.includes(INPUT_RECEIPT_CAPABILITY)) {
        const { cleared } = await owner.client.request("clearInputInterrupted", {
          id, ...wirePin(owner, pin), notificationId: failure.notificationId,
        });
        if (!cleared || this.currentOwner(pin) !== owner) throw this.interruptedError();
      }
      if (this.interruptions.get(key) !== failure) throw this.interruptedError();
      this.interruptions.delete(key);
    }
    return pin;
  }

  watchInput(pin: TerminalPin, listener: NonNullable<ViewHandlers["onInputFailure"]>): () => void {
    const key = inputKey(pin);
    const listeners = this.inputWatchers.get(key) ?? new Set();
    this.inputWatchers.set(key, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.inputWatchers.delete(key);
    };
  }

  private interruptedError(): DaemonRequestError {
    return new DaemonRequestError("Terminal input was interrupted. Check the command before retrying.", "EHANDOVER");
  }

  private checkInput(pin: TerminalPin, listener?: ViewHandlers["onInputFailure"]): void {
    const failure = this.interruptions.get(inputKey(pin));
    if (!failure) return;
    if (listener) {
      failure.notified = true;
      callDaemonListener(listener, false);
    }
    throw this.interruptedError();
  }

  /** A request about one terminal, sent to the daemon that runs it. */
  async request<K extends Exclude<DaemonClientRequestType, "ping" | "list" | "create" | "retire" | "shutdown" | "findByOption" | "prepareHandover" | "handover" | "handoverStatus" | "clearInputInterrupted">>(
    type: K,
    payload: DaemonClientRequestMap[K]["request"] & { id: string } & ExpectedTerminal,
    pin?: TerminalPin,
  ): Promise<DaemonClientRequestMap[K]["response"]> {
    const revision = this.revision(payload.id);
    const terminal = await this.pinTerminal(payload.id, pin);
    if (this.revision(payload.id) !== revision) throw staleTerminal();
    requireMatch(payload, terminal);
    const connected = this.currentOwner(terminal);
    if (["write", "resize", "sendText", "sendKeys", "guardedWrite", "attach"].includes(type)) {
      this.checkInput(terminal);
    }
    const request = connected.client.request as (t: K, p: unknown, options?: DaemonRequestOptions) => Promise<DaemonClientRequestMap[K]["response"]>;
    const message = { ...payload, ...wirePin(connected, terminal) };
    if (type === "guardedWrite") {
      const guarded = message as DaemonClientRequestMap["guardedWrite"]["request"];
      guarded.expect = guardedExpectation(guarded.expect, terminal);
    }
    const onInfoReply = type === "info" && !verifiesTerminalIdentity(connected.identity)
      ? (info: TerminalInfo) => {
          if (info.id === payload.id) this.invalidateReplacedTerminal(connected, info, revision);
        } : undefined;
    const result = type === "processInfo"
      ? await request.call(connected.client, type, message, { timeoutPolicy: "request-only" })
      : onInfoReply ? await request.call(connected.client, type, message, { onInfoReply })
      : await request.call(connected.client, type, message);
    if (type === "info") {
      const info = result as TerminalInfo;
      if (this.revision(payload.id) !== revision || this.currentOwner(terminal) !== connected) throw staleTerminal();
      if (!matchesPin(terminal, pinOf(connected, info))) {
        onInfoReply?.(info);
        throw staleTerminal();
      }
      this.remember(connected, info);
    }
    return result;
  }

  /**
   * Rust waits for physical writes in FIFO order per control socket. Give each
   * active paste its own authenticated socket until this terminal's input queue
   * drains. Never redirect a partial command to a replacement daemon.
   */
  async openInputWriter(id: string, pin?: TerminalPin): Promise<TerminalInputWriter | undefined> {
    const terminal = await this.pinTerminal(id, pin);
    const owner = this.currentOwner(terminal);
    this.checkInput(terminal);
    if (owner.id.engine !== "rust") return;
    const writer = new DaemonClient({ ...owner.paths, controlOnly: true });
    const unsubscribe = owner.client.onDisconnected(() => writer.disconnect());
    // A control-only paste socket relies on its owner for both stream and list invalidations.
    (owner.inputWriters ??= new Map()).set(writer, id);
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      owner.inputWriters?.delete(writer);
      unsubscribe();
      writer.disconnect();
    };
    try {
      // The ping fences earlier key/resize notifications on the main socket.
      const [identity] = await Promise.all([
        writer.connect(),
        owner.client.request("ping", undefined, { timeoutPolicy: "request-only" }),
      ]);
      if (identity.pid !== owner.id.pid || identity.launchNonce !== owner.id.nonce || identity.startedAtMs !== owner.identity.startedAtMs ||
          identity.protocolVersion !== owner.id.protocol || identity.daemonVersion !== owner.id.buildId) {
        throw new DaemonConnectionError("Daemon identity changed before input");
      }
      return {
        write: (payload) => {
          this.checkInput(terminal);
          if (payload.id !== id || this.currentOwner(terminal) !== owner) {
            throw new DaemonConnectionError("Terminal owner changed during input");
          }
          requireMatch(payload, terminal);
          return writer.request("write", { ...payload, ...wirePin(owner, terminal) }, { timeoutPolicy: "request-only" });
        },
        close,
      };
    } catch (error) {
      close();
      throw error;
    }
  }

  /**
   * Whether the daemon running terminal `id` writes `binary` writes as bytes. After an upgrade a
   * terminal can still be owned by an older daemon of the same protocol, which UTF-8 encodes them.
   */
  supportsBinaryWrite(id: string): boolean {
    return this.owners.get(id)?.client.daemon?.capabilities?.includes(BINARY_WRITE_CAPABILITY) === true;
  }

  supportsGuardedForegroundCommand(id: string): boolean {
    return this.owners.get(id)?.client.daemon?.capabilities?.includes(GUARDED_FOREGROUND_COMMAND_CAPABILITY) === true;
  }

  /** Keystrokes and resizes: no reply, dropped while the owning daemon is unreachable. */
  notify(type: "write" | "resize", payload: { id: string } & Record<string, unknown>, pin?: TerminalPin): boolean {
    const connected = this.owners.get(payload.id);
    const terminal = connected?.terminals.get(payload.id);
    if (!connected || !terminal || (pin && !matchesPin(pin, terminal))) return false;
    try {
      requireMatch(payload as ExpectedTerminal, terminal);
      this.checkInput(terminal);
    } catch { return false; }
    if (connected.moving) {
      // Fence input until the transaction is resolved even if the sender has
      // already disconnected. A legacy endpoint cannot transfer a PTY.
      if (!hasLineage(terminal)) return false;
      const size = String(payload.data ?? "").length + 64;
      const queue = connected.queuedInput ??= { size: 0, entries: [] };
      if (type === "resize") {
        const index = queue.entries.findIndex((op) => op.type === "resize" && sameTerminal(op.terminal, terminal));
        if (index >= 0) queue.size -= queue.entries.splice(index, 1)[0].size;
      }
      if (queue.size + size > MAX_HELD_CHARS) return false;
      queue.size += size;
      queue.entries.push({ type, terminal, size, payload: { ...payload, ...wirePin(connected, terminal) } });
      return true;
    }
    try { this.currentOwner(terminal); } catch { return false; }
    return connected.client.notify(type, { ...payload, ...wirePin(connected, terminal) } as never);
  }

  async findByOption(key: string, value: string): Promise<string[]> {
    await this.ready().catch(() => undefined);
    await this.connectOthers(false).catch(() => undefined);
    const revision = this.terminalRevision;
    const found: string[] = [];
    let copies = false;
    for (const connected of this.daemons.values()) {
      try {
        for (const id of await connected.client.request("findByOption", { key, value })) {
          if (found.includes(id)) {
            copies = true;
            continue;
          }
          const previous = this.owners.get(id);
          if (previous && previous !== connected) copies = true;
          if (!previous || previous === connected) {
            const info = await connected.client.request("info", { id }).catch(() => undefined);
            if (info?.id !== id || this.revision(id) > revision || info.options[key] !== value || !connected.client.connected || this.owners.get(id) !== previous) continue;
            if (!connected.moving) this.remember(connected, info);
          }
          found.push(id);
        }
      } catch {
        // An unreachable daemon has nothing to say.
      }
    }
    // A terminal two daemons run is routed to the copy the listing picks.
    if (copies) await this.listConnectedTerminals();
    return found;
  }

  private async ownerOf(id: string): Promise<Connected> {
    const pending = this.owners.get(id)?.moving;
    if (pending) await pending;
    const known = this.owners.get(id);
    if (known?.client.connected) return known;
    if (!known) await this.ready().catch(() => undefined);
    await this.connectOthers(false).catch(() => undefined);
    const reconnected = this.owners.get(id);
    if (reconnected?.client.connected) return reconnected;
    await this.listConnectedTerminals();
    const found = this.owners.get(id);
    if (!found) throw new DaemonConnectionError(`No daemon terminal ${id}`, true);
    if (!found.client.connected) throw new DaemonConnectionError(`Daemon terminal ${id} is unreachable`, true);
    return found;
  }

  private ensureOwn(): Promise<Connected> {
    if (this.own?.client.connected) return Promise.resolve(this.own);
    return this.resolveNewSessionTarget(false);
  }

  private resolveNewSessionTarget(forCreate: boolean): Promise<Connected> {
    const engine = this.targetEngine;
    if (this.ensuring) {
      if (this.resolveEngine(this.ensuring.engine) === engine) return this.ensuring.promise;
      // Keep one launch/retirement decision in flight, then resolve the latest preference.
      const retry = () => this.resolveNewSessionTarget(forCreate);
      return this.ensuring.promise.then(retry, retry);
    }
    const promise = this.selectNewSessionTarget(engine, forCreate).finally(() => {
      this.ensuring = null;
    });
    this.ensuring = { engine, promise };
    return promise;
  }

  private async selectNewSessionTarget(requested: DaemonEngine, forCreate: boolean): Promise<Connected> {
    const { appVersion, endpoints: source } = this.options;
    const incumbent = this.own;
    if (incumbent?.client.connected && incumbent.id.engine === requested
      && incumbent.acceptingTerminals !== false
      && !(appVersion !== undefined && [...this.daemons.values()].some((peer) =>
        peer.id.engine === requested && peer.client.connected && peer.acceptingTerminals !== false
        && compareAppVersions(this.endpointAppVersion(peer), this.endpointAppVersion(incumbent)) === 1))) {
      if (!forCreate || this.isCurrentBuild(incumbent.id)) return incumbent;
      const state = await this.ping(incumbent);
      if (state && state.acceptingTerminals !== false && state.terminals > 0 &&
        (source && !source.local || !incumbent.identity.capabilities?.includes(OWNER_PROOF_CAPABILITY))) return incumbent;
    }
    const candidates = await this.connectOthers(!this.adoptionLooked);
    this.adoptionLooked = true;
    // Initial discovery can establish a host constraint before we classify or retire peers.
    const target = this.resolveEngine(requested);
    const endpoints = [...this.daemons.values()];
    const states = await Promise.all(endpoints.map(async (endpoint) => ({
      endpoint, state: await this.ping(endpoint),
    })));
    this.assertRunning();

    const accepting = states
      .filter((entry): entry is { endpoint: Connected; state: DaemonState } =>
        entry.state !== null && entry.state.acceptingTerminals !== false)
      .sort((a, b) => {
        const currentFirst = source?.isCurrentBuild
          ? Number(this.isCurrentBuild(b.endpoint.id)) - Number(this.isCurrentBuild(a.endpoint.id)) : 0;
        if (appVersion !== undefined) {
          const left = this.endpointAppVersion(a.endpoint);
          const right = this.endpointAppVersion(b.endpoint);
          const order = compareAppVersions(right, left)
            ?? (Number(Boolean(parseAppVersion(right))) - Number(Boolean(parseAppVersion(left))));
          return order || currentFirst || a.endpoint.paths.name.localeCompare(b.endpoint.paths.name);
        }
        return currentFirst || compareDaemonVersions(b.endpoint.id.buildId, a.endpoint.id.buildId);
      });
    const opposite = states.filter(({ endpoint, state }) =>
      endpoint.id.engine !== target && (!state || state.acceptingTerminals !== false || state.terminals > 0));
    const blocker = opposite.find(({ endpoint, state }) =>
      state && state.terminals > 0 && !endpoint.identity.capabilities?.includes(OWNER_PROOF_CAPABILITY));
    const unverified = (await Promise.all(candidates.map(async ({ paths, connected }) =>
      !connected && await this.mayBeRunning(paths) ? paths.engine ?? "node" : null,
    ))).filter((engine) => engine !== null);
    const oppositeUnknown = unverified.some((engine) => engine !== target)
      || opposite.some(({ state }) => !state)
      || [...this.unreachable].some((endpoint) => {
        if (endpoint.id.engine === target) return false;
        return endpoint.acceptingTerminals !== false || !endpoint.identity.capabilities?.includes(OWNER_PROOF_CAPABILITY);
      });
    const legacyRemote = source && !source.local && !source.launchEngine;
    const sameUnknown = unverified.includes(target) || states.some(({ endpoint, state }) => endpoint.id.engine === target && !state)
      || [...this.unreachable].some((endpoint) => {
        if (endpoint.id.engine !== target || endpoint.acceptingTerminals === false) return false;
        // The legacy remote launcher arbitrates publication of its fixed endpoint on the host.
        return !legacyRemote && (source?.launchEngine !== undefined || endpoint.id.buildId !== this.options.daemonVersion);
      });
    this.routingBlock = null;
    if (blocker || oppositeUnknown) {
      // A rollback can reuse a proven Node owner through a Rust transport failure without
      // launching an additional daemon or changing any existing session owner.
      const rollback = target === "node" && source?.preserveBusyAcrossEngines && accepting.find(({ endpoint }) =>
        endpoint.id.engine === "node" && endpoint.identity.capabilities?.includes(OWNER_PROOF_CAPABILITY));
      if (rollback) return this.useEndpoint(rollback.endpoint);
      const fallback = accepting.find(({ endpoint }) => endpoint === incumbent && endpoint.id.engine !== target)
        ?? accepting.find(({ endpoint }) => endpoint.id.engine !== target);
      if (fallback) {
        this.routingBlock = {
          endpoint: fallback.endpoint,
          reason: blocker ? "missing-owner-proof" : "endpoint-unreachable",
        };
        return this.useEndpoint(fallback.endpoint);
      }
      throw new DaemonConnectionError("Cannot safely change daemon target while an endpoint may still own terminals", true);
    }

    const same = accepting.filter(({ endpoint }) => endpoint.id.engine === target);
    const best = same[0];
    if (sameUnknown && !best) {
      throw new DaemonConnectionError("A daemon of the requested engine may still be accepting terminals", true);
    }
    const usingBuild = best && (
      (!this.options.endpoints && best.endpoint.paths.name === this.buildPaths.name)
      || this.isCurrentBuild(best.endpoint.id)
      || (appVersion !== undefined && (compareAppVersions(this.endpointAppVersion(best.endpoint), appVersion) ?? -1) >= 0)
    );
    const busy = same.find(({ state }) => state.terminals > 0);
    const current = same.find(({ endpoint, state }) => endpoint === incumbent && state.terminals > 0);
    // Preserve existing remote deployment arbitration and unproven legacy
    // owners. Launch first so a failed local upgrade leaves the old host accepting.
    if (busy && !usingBuild && !sameUnknown && (!source || source.local)
      && same.every(({ state, endpoint }) => !state.terminals || endpoint.identity.capabilities?.includes(OWNER_PROOF_CAPABILITY))) {
      const next = this.useEndpoint(await this.launchTarget(target));
      for (const { endpoint, state } of same) await this.upgrade(endpoint, next, state);
      await this.retireOtherEngines(target, opposite);
      return this.currentConnection(next);
    }
    const preferred = usingBuild || sameUnknown ? best : busy;
    const selected = usingBuild && (appVersion !== undefined || source?.local || !source) ? best : current ?? preferred;
    if (selected) {
      const next = this.useEndpoint(selected.endpoint);
      if (current && current.endpoint !== next && (!source || source.local)) {
        await this.upgrade(current.endpoint, next, current.state);
      }
      const previous = same.find(({ endpoint, state }) => endpoint === incumbent && endpoint !== next && !state.restoring && state.terminals === 0);
      if (previous) await this.retire(previous.endpoint);
      await this.retireOtherEngines(target, opposite);
      return this.currentConnection(next);
    }

    if (appVersion !== undefined) {
      // Publish the replacement first. Peers with equal or unknown versions remain available.
      const next = this.useEndpoint(await this.launchTarget(target));
      for (const { endpoint, state } of same) if (!state.restoring) await this.retire(endpoint);
      await this.retireOtherEngines(target, opposite);
      return next;
    }

    // Older accepting daemons of the same engine must drain before replacing their build.
    // If retire is unimplemented, keep using the old daemon.
    for (const { endpoint, state } of same) {
      if (state.restoring || !await this.retire(endpoint)) return this.useEndpoint(endpoint);
    }
    await this.retireOtherEngines(target, opposite.filter(({ state }) => state?.terminals === 0));
    const next = this.useEndpoint(await this.launchTarget(target));
    await this.retireOtherEngines(target, opposite.filter(({ state }) => state && state.terminals > 0));
    return next;
  }

  private isCurrentBuild(id: DaemonEndpointId): boolean {
    return this.options.endpoints?.isCurrentBuild?.(id)
      ?? compareDaemonVersions(id.buildId, this.options.daemonVersion) >= 0;
  }

  private endpointAppVersion(endpoint: Connected): string | undefined {
    // The exact configured ID is sufficient evidence for a pre-metadata installation.
    return this.isCurrentBuild(endpoint.id) ? this.options.appVersion : endpoint.paths.appVersion;
  }

  private useEndpoint(endpoint: Connected): Connected {
    this.assertRunning();
    this.own = endpoint;
    return endpoint;
  }

  private async mayBeRunning(paths: DaemonEndpoint): Promise<boolean> {
    const source = this.options.endpoints;
    if (source && !source.local) return paths.engine !== undefined;
    if (!source && paths.name === this.buildPaths.name && this.engine === "node" && this.targetEngine === "node") return false;
    return !endpointIsProvenDead(await probeSocketConnect(paths.socketPath));
  }

  private async ping(endpoint: Connected): Promise<DaemonState | null> {
    const state = await endpoint.client.request("ping").catch(() => null);
    if (state) endpoint.acceptingTerminals = state.acceptingTerminals !== false;
    return state;
  }

  private async upgrade(source: Connected, target: Connected, state: DaemonState): Promise<void> {
    if (source === target || source.id.engine !== target.id.engine || source.transferred) return;
    if (source.moving) return source.moving;
    if (state.restoring || source.attemptedHandover) return;
    if (state.terminals && !source.identity.capabilities?.includes(OWNER_PROOF_CAPABILITY)) return;
    const transferable = state.terminals && process.platform !== "win32" && source.id.engine === "rust" &&
      [source, target].every(({ identity }) => identity.capabilities?.includes(HANDOVER_CAPABILITY));
    if (!transferable) {
      if (state.acceptingTerminals !== false) await this.retire(source);
      return;
    }
    // An independent paste socket must finish on its original endpoint.
    if ((await this.ping(target))?.restoring || source.inputWriters?.size) return;
    if (source.moving || source.attemptedHandover) return source.moving;
    const views = [...this.subscriptions.values()].filter((subscription) => subscription.connected === source);
    if (views.some(({ views }) => [...views.values()].some((view) => !view.replied))) return;
    source.attemptedHandover = true;
    return this.beginMove(source, target);
  }

  private beginMove(source: Connected, target?: Connected): Promise<void> {
    this.movingSources.add(source);
    this.handoverEpoch++;
    this.terminalListing = null;
    source.moving = Promise.resolve().then(() => this.moveTerminals(source, target))
      .finally(() => this.finishMove(source));
    return source.moving;
  }

  private finishMove(source: Connected): void {
    this.movingSources.delete(source);
    this.handoverEpoch++;
    this.terminalListing = null;
    source.moving = undefined;
    // No positive commit or revocation proof means no safe destination.
    if (source.active?.state === "cancel" && !source.transferred) this.flushInput(source, source, source.terminals);
    // A lost decision can never authorize replay, even if a later census
    // finds a terminal with the same name.
    if (source.queuedInput?.entries.length) {
      const pending = new Map(source.queuedInput.entries.map((entry) => [inputKey(entry.terminal), entry.terminal]));
      for (const terminal of pending.values()) this.inputInterrupted(source, source, terminal);
    }
    source.queuedInput = undefined;
    source.transactions = undefined;
    source.active = undefined;
    source.closing = undefined;
  }

  private flushInput(source: Connected, target: Connected, live: ReadonlyMap<string, TerminalPin>): void {
    const queue = source.queuedInput;
    source.queuedInput = undefined;
    const failed = new Set<string>();
    for (const { type, terminal, payload } of queue?.entries ?? []) {
      const { id } = terminal;
      // A failed write still permits the idempotent resize in this batch.
      if (failed.has(id) ? type === "write" : this.interruptions.has(inputKey(terminal))) continue;
      if (!sameTerminal(terminal, live.get(id)) || this.owners.get(id) !== target) {
        if (!failed.has(id)) this.inputInterrupted(source, target, terminal, true);
        failed.add(id);
        continue;
      }
      if (target.client.notify(type, payload as never)) continue;
      if (type === "resize") {
        // Resizes are idempotent. The control request is ordered before any later keys.
        void target.client.request("resize", payload as DaemonClientRequestMap["resize"]["request"])
          .then(({ resized }) => { if (!resized) this.inputInterrupted(source, target, terminal); },
            () => this.inputInterrupted(source, target, terminal));
      } else {
        failed.add(id);
        this.inputInterrupted(source, target, terminal);
      }
    }
  }

  private inputInterrupted(source: Connected, target: Connected, terminal: TerminalPin, ending = false, notificationId?: string): void {
    const key = inputKey(terminal);
    let failure = this.interruptions.get(key);
    if (!failure) {
      failure = { terminal, notified: false };
      this.interruptions.set(key, failure);
    }
    if (notificationId && !failure.notificationId) {
      failure.origin = source;
      failure.notificationId = notificationId;
    }
    if (failure.notified) return;
    const handlers = new Set(this.inputWatchers.get(key));
    for (const subscription of this.subscriptions.values()) {
      if (subscription.connected !== source && subscription.connected !== target) continue;
      for (const view of subscription.views.values()) {
        if (sameTerminal(view.terminal, terminal) && view.handlers.onInputFailure) handlers.add(view.handlers.onInputFailure);
      }
    }
    failure.notified = handlers.size > 0;
    for (const handler of handlers) callDaemonListener(handler, ending);
  }

  private transaction(source: Connected, id?: string): Transaction {
    const transactions = source.transactions ??= new Map();
    let tx = transactions.get(id ?? "");
    if (!tx) {
      tx = { id, state: "pending", deadline: performance.now() + HANDOVER_WINDOW_MS };
      transactions.set(id ?? "", tx);
    }
    return tx;
  }

  private recordDecision(source: Connected, tx: Transaction, state: Transaction["state"],
    target?: Transaction["target"], terminals?: TerminalIdentity[]): void {
    if (source.active?.state === "committed" || tx.state === "committed") return;
    if (state === "committed" && !terminals) return;
    if (tx.state === "cancel" && state !== "committed") return;
    tx.state = state;
    tx.target = target ?? tx.target;
    if (state === "committed") tx.terminals = terminals;
    // An unrelated ticket's cancellation cannot authorize input replay.
    if (state === "committed" || (state !== "cancel" && (!source.active || source.active.state === "cancel"))) {
      source.active = tx;
    }
    source.peerDecision?.();
  }

  private proposalPending(source: Connected, tx: Transaction): boolean {
    return source.active === tx && tx.state === "pending";
  }

  private async proposeMove(source: Connected, target: Connected): Promise<void> {
    const original = terminalMap(await source.client.request("list"));
    for (const [id, terminal] of original) {
      if (!source.terminals.has(id)) source.terminals.set(id, terminal);
    }
    if (source.active) return;
    const prepared = await source.client.request("prepareHandover");
    const tx = this.transaction(source, prepared.transactionId);
    tx.beforeMove ??= [...original.values()];
    source.active ??= tx;
    const claimant = { pid: target.id.pid, nonce: target.id.nonce, startedAtMs: target.identity.startedAtMs };
    this.recordDecision(source, tx, "pending", claimant);
    if (!this.proposalPending(source, tx)) return;
    const { terminals } = await target.client.request("handover", { ticket: prepared.ticket },
      { timeoutMs: HANDOVER_WINDOW_MS, timeoutPolicy: "request-only" });
    this.recordDecision(source, tx, "committed", claimant, terminals);
  }

  private async moveTerminals(source: Connected, proposed?: Connected): Promise<void> {
    if (proposed && !source.active) {
      // A rejected local prepare says nothing about another desktop's ticket.
      await this.proposeMove(source, proposed).catch(() => undefined);
    }
    if (await this.reconcile(source)) return;
    if (proposed && !this.stopped && !source.transferred) {
      await this.retire(source);
      // Peer decisions can arrive on the source control channel while retire
      // is in flight, even when our own ticket was never issued.
      if (source.active?.state === "committed") await this.reconcile(source);
    }
  }

  private async transactionTarget(tx: Transaction): Promise<Connected | undefined> {
    const target = tx.target;
    if (!target) return;
    const find = () => [...this.daemons.values()].find((endpoint) =>
      endpoint.client.connected && this.isTarget(endpoint, { target }));
    const connected = find();
    if (connected) return connected;
    const remaining = tx.deadline - performance.now();
    if (remaining <= 0) return;
    // Discovery may wait on an unrelated host. Share it across poll ticks
    // and bound it by the same absolute deadline as the status requests.
    tx.discovery ??= this.connectOthers(false).then(() => {}, () => {}).finally(() => { tx.discovery = undefined; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([tx.discovery, new Promise<void>((resolve) => {
        timer = setTimeout(resolve, remaining);
        timer.unref?.();
      })]);
    } finally {
      clearTimeout(timer);
    }
    return find();
  }

  private async pollDecision(source: Connected, tx: Transaction): Promise<void> {
    const budget = tx.deadline - performance.now();
    if (budget <= 0 || this.finalDecision(tx)) return;
    await this.waitDecision(source, Math.min(500, budget), this.queryDecision(source, tx));
  }

  private async queryDecision(source: Connected, tx: Transaction): Promise<void> {
    const transactionId = tx.id;
    const remaining = tx.deadline - performance.now();
    if (remaining <= 0) return;
    const timeoutMs = Math.min(500, Math.ceil(remaining));
    if (!transactionId) {
      const target = await this.transactionTarget(tx);
      if (this.finalDecision(tx) || source.active !== tx) return;
      if (!target) {
        // With neither an addressable ticket nor a remaining source there
        // is no evidence to authorize replay on a replacement endpoint.
        if (tx.target && !source.client.connected) tx.state = "unknown";
        return;
      }
      if (tx.state !== "pending") return;
      // Pre-status peers have no ticket lookup. Establish the complete cut
      // with pinned per-terminal probes, never from a partial list.
      const all = tx.beforeMove ?? [...source.terminals.values()].filter(hasLineage);
      if (!all.length) return;
      const proofs = await mapBounded(all, LIST_CONCURRENCY, async (terminal) => {
        if (this.targetClose(source, target, terminal)) return true;
        if (!this.proposalPending(source, tx) || performance.now() >= tx.deadline) return false;
        const info = await target.client.request("info", { id: terminal.id, ...wirePin(target, terminal) },
          { timeoutMs, timeoutPolicy: "request-only" }).catch(() => undefined);
        return !!info && sameTerminal(identityOf(info), terminal);
      });
      if (proofs.every(Boolean) && this.proposalPending(source, tx)) {
        this.recordDecision(source, tx, "committed", tx.target, all);
      }
      return;
    }
    const query = async (endpoint?: Connected) => {
      const budget = Math.ceil(tx.deadline - performance.now());
      if (!endpoint?.client.connected || budget <= 0 || source.active !== tx || this.finalDecision(tx)) return;
      const status = await endpoint.client.request("handoverStatus", { transactionId },
        { timeoutMs: Math.min(timeoutMs, budget), timeoutPolicy: "request-only" }).catch(() => undefined);
      if (source.active !== tx || this.finalDecision(tx)) return;
      if (status?.decision === "committed" && status.terminals) {
        this.recordDecision(source, tx, "committed", tx.target, status.terminals);
      } else if (endpoint === source && status?.decision === "cancel") {
        this.recordDecision(source, tx, "cancel");
      }
    };
    // A source revocation is conclusive even while discovery is stalled.
    // Keep polling the source independently and wake on either peer's event.
    const local = query(source);
    tx.targetPoll ??= this.transactionTarget(tx).then(query).finally(() => { tx.targetPoll = undefined; });
    await Promise.all([local, tx.targetPoll]);
  }

  private async reconcile(source: Connected): Promise<boolean> {
    // A target census is meaningful only AFTER the cut. Pending and unknown
    // decisions can resolve at any point during the Rust ticket lifetime.
    let delay = 40;
    while (source.active && !this.stopped) {
      const tx = source.active;
      if (tx.state === "cancel") return false;
      if (tx.state === "committed") break;
      if (!tx.id && tx.state === "unknown") return false;
      await this.pollDecision(source, tx);
      if (source.active !== tx || this.finalDecision(tx)) continue;
      const remaining = tx.deadline - performance.now();
      if (remaining <= 0) return false;
      await this.waitDecision(source, Math.min(remaining, delay));
      delay = Math.min(400, delay * 2);
    }
    const tx = source.active;
    if (!tx || this.stopped || tx.state !== "committed" || !tx.terminals) return false;
    const original = await this.transactionTarget(tx);
    if (!original || original === source) return false;
    const verified = await this.verifyTarget(original, tx);
    if (!verified) return false;
    const { target, live } = verified;
    if (source.client.connected) {
      await source.client.request("ping", undefined, { timeoutMs: 1500, timeoutPolicy: "request-only" }).catch(() => undefined);
    }
    source.client.interruptUnconfirmed();
    await this.rebindTerminals(source, target, tx.terminals, live);
    return true;
  }

  private finalDecision(tx: Transaction): boolean {
    return tx.state === "committed" || tx.state === "cancel";
  }

  private currentConnection(endpoint: Connected): Connected {
    const current = this.daemons.get(endpoint.paths.name);
    if (current && sameEndpoint(current.id, endpoint.id) && current.identity.startedAtMs === endpoint.identity.startedAtMs) return current;
    return endpoint;
  }

  private async verifyTarget(original: Connected, tx: Transaction): Promise<{ target: Connected; live: Map<string, TerminalIdentity> } | undefined> {
    for (let attempt = 0; attempt < 3 && !this.stopped; attempt++) {
      const target = original.client.connected ? original : await this.transactionTarget(tx);
      if (target && (!sameEndpoint(original.id, target.id) || original.identity.startedAtMs !== target.identity.startedAtMs ||
          !target.identity.capabilities?.includes(HANDOVER_CAPABILITY))) return;
      const list = await target?.client.request("list").catch(() => undefined);
      if (list && target?.client.connected) return { target, live: terminalMap(list) };
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }

  private waitDecision(source: Connected, timeoutMs: number, work?: Promise<unknown>): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        if (source.peerDecision === finish) source.peerDecision = undefined;
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      source.peerDecision = finish;
      void work?.then(finish, finish);
    });
  }

  private isTarget({ id, identity }: Connected, event: Pick<HandoverEvent, "target">): boolean {
    return id.engine === "rust" && id.pid === event.target.pid && id.nonce === event.target.nonce &&
      identity.startedAtMs === event.target.startedAtMs && !!identity.capabilities?.includes(HANDOVER_CAPABILITY);
  }

  private targetClose(source: Connected, target: Connected, terminal: TerminalIdentity): ClosedEvent | undefined {
    return source.closing?.find(({ endpoint, event }) => sameEndpoint(endpoint.id, target.id) &&
      endpoint.identity.startedAtMs === target.identity.startedAtMs && sameTerminal(event.terminal, terminal))?.event;
  }

  private async rebindTerminals(source: Connected, target: Connected, terminals: TerminalIdentity[], live: Map<string, TerminalIdentity>): Promise<void> {
    if (this.stopped) return;
    source.transferred = true;
    source.acceptingTerminals = false;
    if (this.own === source) this.own = target;
    this.unreachable.delete(source);
    const writable = new Map<string, TerminalIdentity>();
    const rebound = new Set<View>();
    const failedCuts = new Set<NonNullable<View["rebind"]>>();
    await Promise.all(terminals.map(async (terminal) => {
      const { id } = terminal;
      if (!sameTerminal(terminal, source.terminals.get(id))) return;
      const previous = this.owners.get(id);
      if (previous && previous !== source && previous !== target) return;
      const current = live.get(id);
      if (current && !sameTerminal(current, terminal)) return;
      const subscription = this.subscriptions.get(source.paths.name + "\u0000" + id);
      // The original and provisional subscription for one logical view
      // share a rebind callback. Cut it exactly once.
      const cuts = new Map<NonNullable<View["rebind"]>, View[]>();
      for (const view of subscription?.views.values() ?? []) {
        if (!view.rebind || view.ended || !sameTerminal(view.terminal, terminal)) continue;
        const group = cuts.get(view.rebind) ?? [];
        group.push(view);
        cuts.set(view.rebind, group);
      }
      // The identity-pinned attach distinguishes a cached final viewport
      // from a live session missing from the census. Keep input queued until
      // all cuts are settled so a newer keystroke cannot overtake the prefix.
      const outcomes = await Promise.all([...cuts].map(async ([rebind, views]) => {
        const result = await rebind(target);
        for (const view of views) {
          if (result === "live" || result === "exited") rebound.add(view);
          view.settleMarker();
        }
        return result;
      }));
      const results = outcomes.filter((result) => result !== "detached");
      if (!current && !results.length && !this.targetClose(source, target, terminal)) {
        const probe = await this.attachTo(target, id, { onData: () => {} },
          { expected: terminal, rebinding: true }).catch(() => undefined);
        if (probe) {
          results.push(probe.exited ? "exited" : "live");
          await probe.detach().catch(() => undefined);
        }
      }
      const closed = this.targetClose(source, target, terminal);
      if (closed) {
        for (const listener of this.eventListeners) callDaemonListener(listener, closed, target.id.buildId);
      }
      if (closed || results.includes("exited")) return;
      if (results.includes("failed")) {
        // All views share one ordered input stream. If the cut failed, end
        // even the siblings already attached on the target after notifying
        // them about any interrupted input.
        for (const rebind of cuts.keys()) failedCuts.add(rebind);
        return;
      }
      if (!current && !results.includes("live")) return;
      const owner = this.owners.get(id);
      if (owner && owner !== source && owner !== target) return;
      const cached = target.terminals.get(id);
      if (cached && !sameTerminal(cached, terminal)) return;
      writable.set(id, terminal);
    }));
    for (const [id, terminal] of writable) {
      if (this.targetClose(source, target, terminal)) {
        writable.delete(id);
        continue;
      }
      const stored = target.terminals.get(id);
      if (!stored) target.terminals.set(id, Object.freeze({ ...terminal }));
      this.owners.set(id, target);
    }
    // Also forget ids that exited before the cut and were omitted by the sender.
    for (const [id, owner] of this.owners) if (owner === source) this.owners.delete(id);
    this.flushInput(source, target, writable);
    for (const subscription of this.subscriptions.values()) {
      if (subscription.connected !== source && subscription.connected !== target) continue;
      for (const view of [...subscription.views.values()]) {
        if (view.ended || rebound.has(view)) continue;
        if (subscription.connected === target && (!view.rebind || !failedCuts.has(view.rebind))) continue;
        view.ended = true;
        callDaemonListener(view.handlers.onDisconnect, "daemon-disconnected");
      }
    }
  }

  private async retire(endpoint: Connected): Promise<boolean> {
    const { appVersion } = this.options;
    if (appVersion !== undefined && compareAppVersions(appVersion, this.endpointAppVersion(endpoint)) !== 1) {
      return false;
    }
    try {
      await endpoint.client.request("retire");
      endpoint.acceptingTerminals = false;
      return true;
    } catch {
      // An idle daemon can close its transport before the retire reply.
      return !endpoint.client.connected && endpoint.acceptingTerminals === false;
    }
  }

  private async retireOtherEngines(target: DaemonEngine, others: { endpoint: Connected; state: DaemonState | null }[]): Promise<void> {
    for (const { endpoint, state } of others) {
      if (target !== this.targetEngine) return;
      if (!state || state.restoring || state.acceptingTerminals === false) continue;
      if (state.terminals > 0 && this.options.endpoints?.preserveBusyAcrossEngines) continue;
      await this.retire(endpoint);
    }
  }

  private localCandidates(): DaemonEndpoint[] {
    let names: string[] = [];
    try {
      names = readdirSync(this.options.runtimeDir);
    } catch {
      // The first launch creates the directory.
    }
    const prefix = endpointNamePrefix();
    return names
      .filter((file) => file.startsWith(prefix) && file.endsWith(".token"))
      .map((file) => daemonEndpointPaths(this.options.runtimeDir, file.slice(prefix.length, -".token".length)));
  }

  private assertRunning(): void {
    if (this.stopped) throw new DaemonConnectionError("已断开", true);
  }

  private async launchTarget(engine: DaemonEngine): Promise<Connected> {
    const source = this.options.endpoints;
    const requestedEngine = this.resolveEngine(engine);
    const builtIn = !source && requestedEngine === "node" && this.engine === "node";
    if (!source?.launchEngine && !(source ? requestedEngine === this.resolveEngine(this.engine) : builtIn)) {
      throw new DaemonConnectionError(`No launcher configured for the ${requestedEngine} daemon`);
    }
    const fixedEndpoint = this.buildPaths;
    if (builtIn && this.daemons.has(fixedEndpoint.name)) {
      throw new DaemonConnectionError("The configured daemon endpoint is still draining", true);
    }
    this.assertRunning();
    this.recordLaunch();
    let paths: DaemonEndpoint;
    if (source) {
      paths = source.launchEngine
        ? await source.launchEngine(requestedEngine)
        : { ...await source.own(), engine: requestedEngine };
      if (this.stopped) source.close();
      this.assertRunning();
      const expectedEngine = this.resolveEngine(requestedEngine);
      if (paths.engine !== expectedEngine) throw new DaemonConnectionError("Daemon launcher returned the wrong engine");
    } else {
      paths = fixedEndpoint;
      const target = await this.options.prepareLaunch?.();
      this.assertRunning();
      try {
        await launchDaemon(this.launchOptions(target));
      } catch (error) {
        if (!(error instanceof DaemonEndpointOccupiedError)) throw error;
        // A concurrent Main may have won the endpoint launch race.
      }
    }
    for (let attempt = 0; attempt < ADOPT_ATTEMPTS; attempt += 1) {
      this.assertRunning();
      const connected = await this.tryConnect(paths);
      if (connected) {
        const state = await this.ping(connected);
        if (state && state.acceptingTerminals !== false) return connected;
        if (state) throw new DaemonConnectionError("The launched daemon endpoint is still draining", true);
      }
      await new Promise((resolve) => setTimeout(resolve, ADOPT_RETRY_MS));
    }
    // Keep other endpoints' forwards alive if this launch alone failed.
    if (this.daemons.size === 0) source?.close();
    throw new DaemonConnectionError(source && !source.local
      ? "后台进程已启动，但无法经 SSH 连接"
      : "Daemon started but could not be reached");
  }

  private launchOptions(target?: { execPath: string; entryPath: string }): DaemonLaunchOptions {
    const execPath = target?.execPath ?? this.options.execPath;
    return {
      entryPath: target?.entryPath ?? this.options.entryPath,
      runtimeDir: this.options.runtimeDir,
      daemonVersion: this.options.daemonVersion,
      ...(execPath ? { execPath } : {}),
      ...(this.options.env ? { env: this.options.env } : {}),
      ...(this.options.extraArgs ? { extraArgs: this.options.extraArgs } : {}),
      ...(this.options.startupTimeoutMs ? { startupTimeoutMs: this.options.startupTimeoutMs } : {}),
    };
  }

  private recordLaunch(): void {
    const now = Date.now();
    while (this.launches.length > 0 && now - this.launches[0] > LAUNCH_WINDOW_MS) this.launches.shift();
    if (this.launches.length >= MAX_LAUNCHES_PER_WINDOW) {
      throw new DaemonConnectionError("The terminal daemon keeps exiting; not starting it again for now");
    }
    this.launches.push(now);
  }

  private tryConnect(paths: DaemonEndpoint): Promise<Connected | null> {
    if (!paths.socketPath) return Promise.resolve(null);
    const current = this.daemons.get(paths.name);
    if (current?.client.connected) {
      // Remote forward paths can be recycled after a daemon or route change.
      if (current.paths === paths || !this.options.endpoints?.invalidate) return Promise.resolve(current);
      current.client.disconnect();
    }
    const underway = this.connecting.get(paths.name);
    if (underway) return underway;
    const connecting = this.connectEndpoint(paths).finally(() => this.connecting.delete(paths.name));
    this.connecting.set(paths.name, connecting);
    return connecting;
  }

  private async connectEndpoint(paths: DaemonEndpoint): Promise<Connected | null> {
    const client = new DaemonClient(paths);
    let identity: DaemonIdentity;
    try {
      identity = await client.connect();
      this.assertRunning();
      if (identity.protocolVersion !== PROTOCOL_VERSION) throw new DaemonConnectionError("Daemon protocol mismatch");
    } catch (error) {
      client.disconnect();
      if (error instanceof DaemonConnectionError && error.stalled) paths.transport?.reportStall();
      return null;
    }
    const id: DaemonEndpointId = {
      engine: paths.engine ?? "node", buildId: identity.daemonVersion, protocol: identity.protocolVersion,
      pid: identity.pid, nonce: identity.launchNonce,
    };
    const connected: Connected = { paths, client, id, identity, terminals: new Map() };
    this.daemons.set(paths.name, connected);
    let reconnected = false;
    for (const previous of this.unreachable) {
      const sameInstance = sameEndpoint(previous.id, id);
      const replaced = previous.paths.name === paths.name && previous.id.nonce !== id.nonce;
      if (!sameInstance && !replaced) continue;
      if (previous !== this.own) reconnected = true;
      if (sameInstance && identity.startedAtMs === previous.identity.startedAtMs) {
        connected.acceptingTerminals = previous.acceptingTerminals;
        // Only a server that can atomically check the pin may reuse a cached
        // route across control connections. Legacy peers need a fresh census.
        if (verifiesTerminalIdentity(identity)) {
          for (const [key, pin] of previous.terminals) if (hasLineage(pin)) connected.terminals.set(key, pin);
        }
      }
      this.unreachable.delete(previous);
      if (this.own === previous) this.own = connected;
      if (this.routingBlock?.endpoint === previous) {
        if (sameInstance) this.routingBlock.endpoint = connected;
        else this.routingBlock = null;
      }
      for (const [sessionId, owner] of this.owners) {
        if (owner === previous && !previous.moving && connected.terminals.has(sessionId)) {
          this.owners.set(sessionId, connected);
        }
      }
    }
    client.onEvent((event) => {
      if (event.event === "handover" || event.event === "handoverUnknown" ||
          event.event === "handoverStart" || event.event === "handoverCancel") {
        if (connected.transferred || !this.options.endpoints?.local || id.engine !== "rust" ||
            !identity.capabilities?.includes(HANDOVER_CAPABILITY)) return;
        if (!connected.moving && event.event === "handoverCancel") return;
        const tx = this.transaction(connected, event.transactionId);
        if (event.event === "handoverStart" && !this.finalDecision(tx)) {
          tx.beforeMove = event.terminals ?? tx.beforeMove;
          // The source has actually frozen for this ticket. It takes priority
          // over an unaccepted local proposal and its eventual cancellation.
          if (connected.active?.state !== "committed") connected.active = tx;
        }
        for (const terminal of event.terminals ?? []) {
          if (!connected.terminals.has(terminal.id)) connected.terminals.set(terminal.id, Object.freeze({ ...terminal }));
        }
        const state = event.event === "handover" ? "committed" : event.event === "handoverCancel" ? "cancel"
          : event.event === "handoverUnknown" ? "unknown" : "pending";
        this.recordDecision(connected, tx, state, event.target, event.terminals);
        if (!connected.moving) void this.beginMove(connected).catch(() => undefined);
        return;
      }
      const owner = this.owners.get(event.sessionId);
      if (event.event === "created" || event.event === "closed" || event.event === "exit") {
        if (!verifiesTerminalIdentity(identity)) this.cancelLegacyWriters(connected, event.sessionId);
        this.advanceLifecycle(event.sessionId);
      }
      if (event.event === "inputInterrupted") {
        const current = connected.terminals.get(event.sessionId);
        const terminal = !event.terminal || matchesPin(event.terminal, current) ? current : event.terminal;
        if (!terminal) return;
        if (connected.moving && sameTerminal(terminal, connected.terminals.get(event.sessionId))) {
          const queue = connected.queuedInput;
          if (queue) queue.entries = queue.entries.filter((entry) => {
            if (!sameTerminal(entry.terminal, terminal)) return true;
            queue.size -= entry.size;
            return false;
          });
        }
        this.inputInterrupted(connected, owner ?? connected, terminal, false, event.notificationId);
        return;
      }
      // A reconnected legacy endpoint has no trusted cache yet. Its created
      // event carries a fresh identity and can establish a new route just as
      // a list would. A disconnected owner's pin still fences older commands.
      const restored = event.event === "created" && owner && !owner.client.connected &&
        !owner.moving && owner.paths.name === connected.paths.name;
      if (owner && owner !== connected && !restored) {
        if (owner.moving && event.event === "closed" && sameTerminal(event.terminal, owner.terminals.get(event.sessionId))) {
          (owner.closing ??= []).push({ endpoint: connected, event });
        }
        return;
      }
      if (event.event === "created") {
        const previous = this.terminalIdentity(event.sessionId);
        const pin = this.remember(connected, event.info);
        if (previous && pin && !matchesPin(previous, pin)) this.interruptions.delete(inputKey(previous));
      }
      if (event.event === "closed") {
        const terminal = connected.terminals.get(event.sessionId);
        if (terminal && event.terminal && !sameTerminal(terminal, event.terminal)) return;
        if (terminal) this.interruptions.delete(inputKey(terminal));
        connected.terminals.delete(event.sessionId);
        this.owners.delete(event.sessionId);
      }
      for (const listener of this.eventListeners) callDaemonListener(listener, event, id.buildId);
    });
    client.onDisconnected((error) => this.handleDisconnect(connected, error));
    if (reconnected) for (const listener of this.reconnectListeners) callDaemonListener(listener);
    if (this.reconnectTimer && this.own && !this.own.client.connected && id.engine === this.own.id.engine
      && (this.options.appVersion !== undefined
        ? compareAppVersions(this.endpointAppVersion(connected), this.endpointAppVersion(this.own)) === 1
        : compareDaemonVersions(id.buildId, this.own.id.buildId) > 0)) {
      // Discovery can wake recovery as soon as a newer build is reachable during an upgrade.
      this.scheduleReconnect(0);
    }
    return connected;
  }

  private async discoverOthers(): Promise<void> {
    let probes: EndpointProbe[] = [];
    let complete = true;
    try {
      probes = await this.connectOthers(false);
    } catch {
      complete = false;
    }
    this.discoveryResult = { probes, complete };
    const own = this.own;
    if (own?.client.connected && own.acceptingTerminals !== false) {
      for (const endpoint of this.daemons.values()) {
        const eligible = endpoint.acceptingTerminals !== false || (this.options.endpoints?.local &&
          !endpoint.transferred && !endpoint.attemptedHandover && endpoint.identity.capabilities?.includes(HANDOVER_CAPABILITY));
        if (endpoint !== own && endpoint.id.engine === own.id.engine && eligible
          && (this.options.appVersion !== undefined
            ? compareAppVersions(this.endpointAppVersion(own), this.endpointAppVersion(endpoint)) === 1
            : this.options.endpoints?.isCurrentBuild
            ? this.isCurrentBuild(own.id) && !this.isCurrentBuild(endpoint.id)
            : compareDaemonVersions(endpoint.id.buildId, own.id.buildId) < 0)) {
          if (!this.options.endpoints || this.options.endpoints.local) {
            const state = await this.ping(endpoint);
            if (state) await this.upgrade(endpoint, own, state);
          } else {
            await this.retire(endpoint);
          }
        }
      }
    }
    await this.restoreOrphans();
    if (this.options.endpoints) {
      await this.options.endpoints.cleanup().catch(() => undefined);
      return;
    }
    await removeDeadDaemonLeftovers({
      runtimeDir: this.options.runtimeDir,
      ownVersion: this.options.daemonVersion,
      ...(this.options.daemonHostRootDir ? { daemonHostRootDir: this.options.daemonHostRootDir } : {}),
      ...(this.options.ownHostDir ? { ownHostDir: this.options.ownHostDir } : {}),
    }).catch(() => undefined);
  }

  private connectOthers(initial: boolean): Promise<EndpointProbe[]> {
    if (this.probing) {
      if (initial && !this.probing.initial && this.options.endpoints) {
        // Initial selection may depend on preparation and strict discovery errors.
        const retry = () => this.connectOthers(true);
        return this.probing.promise.then(retry, retry);
      }
      return this.probing.promise;
    }
    const promise = this.probeEndpoints(initial).finally(() => { this.probing = null; });
    this.probing = { initial, promise };
    return promise;
  }

  private async probeEndpoints(initial: boolean): Promise<EndpointProbe[]> {
    const source = this.options.endpoints;
    const unreachable = [...this.unreachable];
    let paths: DaemonEndpoint[];
    try {
      paths = source
        ? await (initial && source.candidates ? source.candidates() : source.others(new Set(this.daemons.keys())))
        : this.localCandidates();
    } catch (error) {
      if (initial || (source && !source.local) || source?.launchEngine) throw error;
      return [];
    }
    if (this.stopped) return [];
    const localProbe = !source || Boolean(source.local);
    const found = await Promise.all(paths.map(async (paths): Promise<EndpointProbe> => {
      const connected = await this.tryConnect(paths);
      if (connected || !localProbe || !paths.socketPath) return { paths, connected };
      // A local daemon leftover whose socket refuses/is missing is proven dead,
      // not an unreachable live daemon — do not poison terminal discovery completeness.
      const provenDead = endpointIsProvenDead(await probeSocketConnect(paths.socketPath));
      return { paths, connected, ...(provenDead ? { provenDead: true } : {}) };
    }));
    // For a legacy remote source, only a completed census can establish absence.
    const remoteNames = source && !source.local && !source.isDead ? new Set(paths.map(({ name }) => name)) : null;
    for (const endpoint of unreachable) {
      if (!this.unreachable.has(endpoint)) continue;
      const dead = source?.isDead
        ? await source.isDead(endpoint.id).catch(() => false)
        : remoteNames ? !remoteNames.has(endpoint.paths.name)
        : processIsGone(endpoint.id.pid) || endpointIsProvenDead(await probeSocketConnect(endpoint.paths.socketPath));
      if (!dead || !this.unreachable.delete(endpoint)) continue;
      if (this.routingBlock?.endpoint === endpoint) this.routingBlock = null;
      for (const [id, owner] of this.owners) if (owner === endpoint) this.owners.delete(id);
    }
    return found;
  }

  private handleDisconnect(connected: Connected, error?: DaemonConnectionError): void {
    if (this.daemons.get(connected.paths.name) === connected) this.daemons.delete(connected.paths.name);
    if (this.stopped || connected.transferred) return;
    if (connected.moving) {
      connected.peerDecision?.();
      const after = () => this.handleDisconnect(connected, error);
      void connected.moving.then(after, after);
      return;
    }
    this.unreachable.add(connected);
    this.options.endpoints?.invalidate?.(connected.paths, error?.stalled === true);
    if (this.own !== connected) {
      this.scheduleOrphanRestore();
      return;
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(delayMs?: number): void {
    if (this.stopped || (this.reconnectTimer && delayMs === undefined)) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const delays = this.options.reconnectDelaysMs ?? [100, 500, 1_000, 2_000, 5_000];
    const delay = delayMs ?? delays[Math.min(this.reconnectAttempt, delays.length - 1)];
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnectAttempt += 1;
      this.ensureOwn().then(
        () => {
          if (this.stopped) return;
          this.reconnectAttempt = 0;
          for (const listener of this.reconnectListeners) callDaemonListener(listener);
        },
        () => this.scheduleReconnect(),
      );
    }, delay);
    this.reconnectTimer.unref?.();
  }
}
