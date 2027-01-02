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
} from "../../daemon/protocol/daemon-protocol";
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

type HandoverEvent = Extract<DaemonEvent, { event: "handover" }>;
type Connected = {
  paths: DaemonEndpoint;
  client: DaemonClient;
  id: DaemonEndpointId;
  identity: DaemonIdentity;
  acceptingTerminals?: boolean;
  moving?: Promise<void>;
  peerDecision?: (event?: HandoverEvent) => void;
  transferred?: boolean;
  attemptedHandover?: boolean;
  inputWriters?: number;
  queuedInput?: { size: number; send: (() => void)[] };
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
  onExit?: (exitCode: number, signal: number | null) => void;
  onGap?: () => void;
  onShell?: (event: DaemonShellEvent) => void;
  /** The connection to the daemon running the terminal dropped; the attachment is gone. */
  onDisconnect?: (reason?: TerminalDisconnectReason) => void;
};

type AttachedMarker = Extract<DaemonEvent, { event: "attached" }>;
type AttachResult = DaemonClientRequestMap["attach"]["response"] & { detach: () => Promise<void> };

/** One view of a terminal: events are held until it has its snapshot and found its marker. */
type View = {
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
  rebind?: (target: Connected) => Promise<void>;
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
  if (event.streamSeq !== undefined) {
    if (view.lastSeq !== undefined && event.streamSeq <= view.lastSeq) return;
    view.lastSeq = event.streamSeq;
  }
  const { handlers } = view;
  if (event.event === "exit") {
    view.ended = true;
    callDaemonListener(handlers.onExit, event.exitCode, event.signal);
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
  private handoverEpoch = 0;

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
      const { restored } = await own.client.request("restoreOrphans");
      for (const id of restored) this.owners.set(id, own);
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
  async attach(id: string, handlers: ViewHandlers, scrollbackRows?: number): Promise<AttachResult> {
    const observer = screenAttachmentObserver.getStore();
    let connected = await this.ownerOf(id);
    // The authoritative daemon keeps earlier rows at this cut for screenHistoryPage.
    // A legacy daemon must still seed the whole local mirror or those rows would be lost.
    const options = {
      scrollbackRows,
      layered: scrollbackRows === undefined && connected.client.authoritativeScreen &&
        process.env.MOSHI_DISABLE_LAYERED_RESTORE !== "1",
    };
    if (!observer && !connected.identity.capabilities?.includes(HANDOVER_CAPABILITY)) {
      return this.attachTo(connected, id, handlers, options);
    }

    // Keep the old subscription through recovery so an exit racing the new attach can still
    // reach the PTY. If the new cut succeeds, it gets its own ordered stream exit.
    let current: AttachResult;
    let closed = false;
    let recovering = false;
    let exitDuringRecovery: [number, number | null] | undefined;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      await current?.detach();
    };
    const onExit = (code: number, signal: number | null): void => {
      if (closed) return;
      if (recovering) exitDuringRecovery = [code, signal];
      else callDaemonListener(handlers.onExit, code, signal);
    };
    const onDisconnect = (reason: TerminalDisconnectReason = "daemon-disconnected"): void => {
      if (closed) return;
      callDaemonListener(close);
      callDaemonListener(handlers.onDisconnect, reason);
    };
    const recover = async (target?: Connected): Promise<void> => {
      // A gap arriving during a cut is covered by the new snapshot. Only
      // request a separate snapshot on the old endpoint after a rollback.
      if (!target && connected.moving) {
        const original = connected;
        await original.moving;
        if (original !== connected) return;
      }
      if (closed || recovering) return;
      if (target) connected = target;
      recovering = true;
      try {
        const next = await attach();
        if (closed) {
          await next.result.detach();
          return;
        }
        const previous = current;
        current = next.result;
        callDaemonListener(previous.detach);
        observer?.(next.screenAttachment);
        if (handlers.onSnapshot) callDaemonListener(handlers.onSnapshot, next.result.snapshot);
        else callDaemonListener(handlers.onData, "\x1bc" + snapshotText(next.result.snapshot));
      } catch {
        if (exitDuringRecovery) callDaemonListener(handlers.onExit, ...exitDuringRecovery);
        else onDisconnect();
      } finally {
        recovering = false;
        exitDuringRecovery = undefined;
      }
    };
    const attach = async () => {
      const listeners = new Set<(event: DaemonShellEvent) => void>();
      const result = await this.attachTo(connected, id, {
        onData: handlers.onData, onExit, onDisconnect, onGap: observer ? recover : handlers.onGap,
        onShell: observer ? (event) => { for (const listener of listeners) callDaemonListener(listener, event); } : handlers.onShell,
      }, { ...options, rebind: recover });
      const screenAttachment: ScreenAttachment = { snapshot: result.snapshot, screen: result.screen };
      if (result.screen && result.barrier && connected.client.authoritativeScreen) {
        screenAttachment.authority = this.authorityScreen(connected, id, (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        }, result.setOutputPaused);
      }
      return { result, screenAttachment };
    };
    const joined = await attach();
    current = joined.result;
    observer?.(joined.screenAttachment);
    return { ...current, detach: close };
  }

  private async attachTo(
    connected: Connected,
    id: string,
    handlers: ViewHandlers,
    options: { scrollbackRows?: number; layered?: boolean; atCut?: () => void; rebind?: View["rebind"] },
  ): Promise<AttachResult & { barrier?: AttachBarrier; setOutputPaused?: AuthorityScreen["setOutputPaused"] }> {
    const subscription = this.subscriptionFor(connected, id);
    const viewId = randomUUID();
    let settleMarker!: View["settleMarker"];
    const waitMarker = new Promise<AttachedMarker | undefined>((resolve) => { settleMarker = resolve; });
    const view: View = { handlers, held: [], heldChars: 0, settleMarker, atCut: options.atCut, rebind: options.rebind, gapped: false };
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
        ...(options.scrollbackRows !== undefined ? { scrollbackRows: options.scrollbackRows } : {}),
        ...(options.layered ? { screenViewport: true } : {}),
      });
      let barrier: AttachBarrier | undefined;
      view.expectsMarker = sequenced || attached.attachmentId === viewId;
      if (sequenced) {
        timer = setTimeout(() => {
          if (connected.paths.transport?.route === "uplink") client.checkHealth();
          else client.transportStalled("attach-marker-timeout");
          view.settleMarker();
        }, 30_000);
        const marker = await waitMarker;
        if (!marker) throw new DaemonConnectionError("Daemon attach marker was lost", true);
        barrier = barrierFor(marker, attached);
      }
      if (!client.connected || subscription.views.get(viewId) !== view) {
        throw new DaemonConnectionError("Daemon connection lost during attach", true);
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
      return { ...attached, barrier, setOutputPaused, detach: () => this.releaseView(subscription, viewId) };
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
    setOutputPaused?: AuthorityScreen["setOutputPaused"],
  ): AuthorityScreen {
    const { client } = connected;
    const epoch = client.connectionEpoch;
    // Only turn an expired continuation into a partial result when this
    // authority actually returned the preceding page on this connection.
    const continuations = new Map<string, { snapshotId: string; startLine: number }>();
    const current = () => client.connected && client.connectionEpoch === epoch;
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
        const view = await this.attachTo(connected, id, { onData: () => undefined }, { layered, atCut, scrollbackRows });
        await view.detach();
        return view;
      }),
      readScreenText: (historyLines) => readWhileCurrent(async () =>
        (await client.request("screenText", { id, historyLines })).text),
      getModes: () => readWhileCurrent(() => client.request("screenModes", { id })),
      onShellEvent,
      readHistoryPage: async (request) => {
        const { snapshotId, cursor } = request;
        const page = await readWhileCurrent(() => client.request("screenHistoryPage", { id, ...request }));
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
              id, snapshotId, cursor: page.nextCursor!, lines: 1,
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
      const payload = { id: subscription.id, pauseOutput: paused };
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
    if (!subscription.views.delete(viewId)) return;
    if (subscription.views.size > 0) {
      void this.updateOutputPause(subscription);
      return;
    }
    subscription.off();
    const { client } = subscription.connected;
    if (client.connected) await client.request("detach", { id: subscription.id }).catch(() => undefined);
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
    const pending = this.owners.get(target)?.moving;
    if (pending) await pending;
    const owner = this.owners.get(target);
    if (owner) {
      if (!owner.client.connected) return;
      const info = await owner.client.request("info", { id: target }).catch(() => undefined);
      if (info?.id === target && owner.client.connected && this.owners.get(target) === owner) {
        return { ...info, daemonVersion: owner.id.buildId };
      }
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
    const connected = [...this.daemons.values()];
    const result = (async (): Promise<ConnectedTerminalListing> => {
      const rows = await mapBounded(connected, LIST_CONCURRENCY, async (endpoint) => {
        try {
          const remote = this.options.endpoints && !this.options.endpoints.local;
          const terminals = await endpoint.client.request("list", undefined, {
            timeoutMs: remote && endpoint.paths.transport?.route !== "uplink" ? 6_000 : undefined,
            timeoutPolicy: "verify-transport",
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
        if ("error" in row) {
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
      return { answered, failed, copies };
    })();
    const shared = result.finally(() => {
      if (this.terminalListing === shared) this.terminalListing = null;
    });
    this.terminalListing = shared;
    return shared;
  }

  private async listConnectedTerminals(listing?: { complete: boolean; signal?: AbortSignal; target?: string }): Promise<ManagedTerminal[]> {
    const epoch = this.handoverEpoch;
    const snapshot = await waitWithSignal(this.listConnectedSnapshot(), listing?.signal);
    // A list RPC sent to the former owner can complete after the new cut.
    if (epoch !== this.handoverEpoch) return this.listConnectedTerminals(listing);
    listing?.signal?.throwIfAborted();
    const { answered, failed, copies } = snapshot;
    if (listing && failed.size > 0) listing.complete = false;
    const all: ManagedTerminal[] = [];
    for (const [id, found] of copies) {
      const owner = this.owners.get(id);
      // A slow list can leave a live owner connected. Neither a timeout nor a
      // lost transport authorizes switching the terminal to a duplicate restore.
      if (owner && (failed.has(owner) || this.unreachable.has(owner))) continue;
      const { terminal, connected } = this.chooseCopy(id, found);
      this.owners.set(id, connected);
      all.push({ ...terminal, daemonVersion: connected.id.buildId });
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
    const info = await target.client.request("create", request);
    this.owners.set(info.id, target);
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

  /** A request about one terminal, sent to the daemon that runs it. */
  async request<K extends Exclude<DaemonClientRequestType, "ping" | "list" | "create" | "retire" | "shutdown" | "findByOption" | "prepareHandover" | "handover">>(
    type: K,
    payload: DaemonClientRequestMap[K]["request"] & { id: string },
  ): Promise<DaemonClientRequestMap[K]["response"]> {
    const connected = await this.ownerOf(payload.id);
    const request = connected.client.request as (t: K, p: unknown, options?: DaemonRequestOptions) => Promise<DaemonClientRequestMap[K]["response"]>;
    return request.call(connected.client, type, payload, type === "processInfo" ? { timeoutPolicy: "request-only" } : undefined);
  }

  /**
   * Rust waits for physical writes in FIFO order per control socket. Give each
   * active paste its own authenticated socket until this terminal's input queue
   * drains. Never redirect a partial command to a replacement daemon.
   */
  async openInputWriter(id: string): Promise<TerminalInputWriter | undefined> {
    const pending = this.owners.get(id)?.moving;
    if (pending) await pending;
    const owner = this.owners.get(id);
    if (!owner?.client.connected) throw new DaemonConnectionError("Terminal disconnected before input");
    if (owner.id.engine !== "rust") return;
    const writer = new DaemonClient({ ...owner.paths, controlOnly: true });
    const unsubscribe = owner.client.onDisconnected(() => writer.disconnect());
    owner.inputWriters = (owner.inputWriters ?? 0) + 1;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      owner.inputWriters = (owner.inputWriters ?? 1) - 1;
      unsubscribe();
      writer.disconnect();
    };
    try {
      // The ping fences earlier key/resize notifications on the main socket.
      const [identity] = await Promise.all([
        writer.connect(),
        owner.client.request("ping", undefined, { timeoutPolicy: "request-only" }),
      ]);
      if (identity.pid !== owner.id.pid || identity.launchNonce !== owner.id.nonce ||
          identity.protocolVersion !== owner.id.protocol || identity.daemonVersion !== owner.id.buildId) {
        throw new DaemonConnectionError("Daemon identity changed before input");
      }
      return {
        write: (payload) => {
          if (payload.id !== id || !owner.client.connected || this.owners.get(id) !== owner) {
            throw new DaemonConnectionError("Terminal owner changed during input");
          }
          return writer.request("write", payload, { timeoutPolicy: "request-only" });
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
  notify(type: "write" | "resize", payload: { id: string } & Record<string, unknown>): boolean {
    const connected = this.owners.get(payload.id);
    if (connected?.moving) {
      // Fence keystrokes and resizes until ownership is known. A bounded queue
      // applies the same backpressure as the normal notification path.
      const size = String(payload.data ?? "").length + 64;
      const queue = connected.queuedInput ??= { size: 0, send: [] };
      if (queue.size + size > MAX_HELD_CHARS) return false;
      queue.size += size;
      queue.send.push(() => this.owners.get(payload.id)?.client.notify(type, payload as never));
      return true;
    }
    return connected ? connected.client.notify(type, payload as never) : false;
  }

  async findByOption(key: string, value: string): Promise<string[]> {
    await this.ready().catch(() => undefined);
    await this.connectOthers(false).catch(() => undefined);
    const found: string[] = [];
    let copies = false;
    for (const connected of this.daemons.values()) {
      try {
        for (const id of await connected.client.request("findByOption", { key, value })) {
          if (found.includes(id)) {
            copies = true;
            continue;
          }
          if (!this.owners.has(id)) this.owners.set(id, connected);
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
      return next;
    }
    const preferred = usingBuild || sameUnknown ? best : busy;
    const selected = usingBuild && (appVersion !== undefined || source?.local || !source) ? best : current ?? preferred;
    if (selected) {
      const next = this.useEndpoint(selected.endpoint);
      if (current && current.endpoint !== next && (!source || source.local)) {
        await this.upgrade(current.endpoint, next, current.state);
      }
      const previous = same.find(({ endpoint, state }) => endpoint === incumbent && endpoint !== next && state.terminals === 0);
      if (previous) await this.retire(previous.endpoint);
      await this.retireOtherEngines(target, opposite);
      return next;
    }

    if (appVersion !== undefined) {
      // Publish the replacement first. Peers with equal or unknown versions remain available.
      const next = this.useEndpoint(await this.launchTarget(target));
      for (const { endpoint } of same) await this.retire(endpoint);
      await this.retireOtherEngines(target, opposite);
      return next;
    }

    // Older accepting daemons of the same engine must drain before replacing their build.
    // If retire is unimplemented, keep using the old daemon.
    for (const { endpoint } of same) {
      if (!await this.retire(endpoint)) return this.useEndpoint(endpoint);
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
    if (source.attemptedHandover) return;
    if (state.terminals && !source.identity.capabilities?.includes(OWNER_PROOF_CAPABILITY)) return;
    const transferable = state.terminals && process.platform !== "win32" && source.id.engine === "rust" &&
      [source, target].every(({ identity }) => identity.capabilities?.includes(HANDOVER_CAPABILITY));
    if (!transferable) {
      if (state.acceptingTerminals !== false) await this.retire(source);
      return;
    }
    // An independent paste socket must finish on its original endpoint.
    if (state.restoring || (await this.ping(target))?.restoring || source.inputWriters) return;
    if (source.moving || source.attemptedHandover) return source.moving;
    const views = [...this.subscriptions.values()].filter((subscription) => subscription.connected === source);
    if (views.some(({ views }) => [...views.values()].some((view) => !view.replied))) return;
    source.attemptedHandover = true;
    source.moving = this.moveTerminals(source, target).finally(() => this.finishMove(source));
    return source.moving;
  }

  private finishMove(source: Connected): void {
    source.moving = undefined;
    this.flushInput(source);
  }

  private flushInput(source: Connected): void {
    const queue = source.queuedInput;
    source.queuedInput = undefined;
    for (const send of queue?.send ?? []) send();
  }

  private async moveTerminals(source: Connected, target: Connected): Promise<void> {
    let ids: string[];
    let original: TerminalInfo[] = [];
    try {
      original = await source.client.request("list");
      const { ticket } = await source.client.request("prepareHandover");
      ({ ids } = await target.client.request("handover", { ticket }, { timeoutMs: 12_000, timeoutPolicy: "request-only" }));
    } catch {
      // A control reply can be lost after commit. Require the original PID and
      // lineage on the target before rebinding any view in that case.
      const live = await target.client.request("list").catch(() => []);
      ids = original.filter(({ id, pid, daemon }) => daemon && live.some((info) =>
        info.id === id && info.pid === pid && info.daemon?.lineageId === daemon.lineageId &&
        info.daemon?.generation === daemon.generation)).map(({ id }) => id);
      if (!ids.length) {
        await this.retire(source);
        return;
      }
    }
    await this.rebindTerminals(source, target, ids);
  }

  private awaitPeerHandover(source: Connected): void {
    const decision = new Promise<HandoverEvent | undefined>((resolve) => {
      const timer = setTimeout(() => source.peerDecision?.(), 12_000);
      timer.unref?.();
      source.peerDecision = (event) => {
        clearTimeout(timer);
        source.peerDecision = undefined;
        resolve(event);
      };
    });
    source.moving = decision.then((event) => event && this.followHandover(source, event))
      .catch(() => undefined).finally(() => this.finishMove(source));
  }

  private async followHandover(source: Connected, event: HandoverEvent): Promise<void> {
    // Another desktop can have performed the transfer. Only follow the same
    // authenticated local instance; never take a socket name from the event.
    await this.connectOthers(false);
    const target = [...this.daemons.values()].find(({ id, identity }) =>
      id.engine === "rust" && id.pid === event.target.pid && id.nonce === event.target.nonce &&
      identity.startedAtMs === event.target.startedAtMs && identity.capabilities?.includes(HANDOVER_CAPABILITY));
    if (!target || target === source || this.stopped) return;
    await this.rebindTerminals(source, target, event.ids);
  }

  private async rebindTerminals(source: Connected, target: Connected, ids: string[]): Promise<void> {
    if (this.stopped) return;
    source.transferred = true;
    source.acceptingTerminals = false;
    if (this.own === source) this.own = target;
    this.unreachable.delete(source);
    this.handoverEpoch++;
    this.terminalListing = null;
    const rebind: Promise<void>[] = [];
    for (const id of ids) {
      const previous = this.owners.get(id);
      if (previous && previous !== source && previous !== target) continue;
      this.owners.set(id, target);
      const subscription = this.subscriptions.get(`${source.paths.name}\u0000${id}`);
      for (const view of subscription?.views.values() ?? []) {
        if (view.rebind && !view.ended) rebind.push(view.rebind(target));
      }
    }
    // Flush in the same turn as the ownership change, before newer input
    // can overtake the queued keys while views are awaiting their barriers.
    this.flushInput(source);
    await Promise.all(rebind);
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
      if (!state || state.acceptingTerminals === false) continue;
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
    const connected: Connected = { paths, client, id, identity };
    this.daemons.set(paths.name, connected);
    let reconnected = false;
    for (const previous of this.unreachable) {
      const sameInstance = sameEndpoint(previous.id, id);
      const replaced = previous.paths.name === paths.name && previous.id.nonce !== id.nonce;
      if (!sameInstance && !replaced) continue;
      if (previous !== this.own) reconnected = true;
      if (sameInstance) connected.acceptingTerminals = previous.acceptingTerminals;
      this.unreachable.delete(previous);
      if (this.own === previous) this.own = connected;
      if (this.routingBlock?.endpoint === previous) {
        if (sameInstance) this.routingBlock.endpoint = connected;
        else this.routingBlock = null;
      }
      for (const [sessionId, owner] of this.owners) {
        if (owner === previous) this.owners.set(sessionId, connected);
      }
    }
    client.onEvent((event) => {
      if (event.event === "handover" || event.event === "handoverStart" || event.event === "handoverCancel") {
        if (connected.transferred || !this.options.endpoints?.local || id.engine !== "rust" ||
            !identity.capabilities?.includes(HANDOVER_CAPABILITY)) return;
        // A Main that connected mid-transfer may see only the commit.
        if (!connected.moving && event.event !== "handoverCancel") this.awaitPeerHandover(connected);
        if (event.event === "handover") connected.peerDecision?.(event);
        if (event.event === "handoverCancel") connected.peerDecision?.();
        return;
      }
      const owner = this.owners.get(event.sessionId);
      if (owner && owner !== connected) return;
      if (event.event === "created") this.owners.set(event.sessionId, connected);
      if (event.event === "closed") this.owners.delete(event.sessionId);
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
