import { TerminalSessionEndedError } from "../terminal/TerminalSessionEndedError";
import { privateLaunchEnvironment } from "../../shared/agent-launch-environment";
import { isResumableAgent, type DaemonTerminalIdentity, type ResumableAgent } from "../../shared/hook-contracts";
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import type { HostRecord } from "../../shared/contracts";
import type { PaneAgentState, PaneHookState } from "../../shared/hook-contracts";
import { isLocalHost, type LocalHostFields } from "../../shared/session-keeper";
import { mergeSessionSubagents } from "../../shared/subagent-roster";
import { currentLocalUser } from "../local-user";
import { HeadlessEmulator } from "../../daemon/emulation/headless-emulator";
import { identityOf, matchesPin, pinArgs, staleTerminal, type TerminalPin } from "../daemon/terminal-pin";
import type { DaemonEvent, NotedLaunch, ProcessInfo, TerminalInfo } from "../../daemon/protocol/daemon-protocol";
import { capturePane } from "../../daemon/terminal/capture-pane";
import * as agentOps from "../daemon/daemon-agent-ops";
import type { DaemonOpsClient } from "../daemon/daemon-agent-ops";
import type { ManagedTerminal } from "../daemon/daemon-manager";
import type { ChoiceKey, ChoicePaneState, PasteResult, SendResult, StartAgentResult, TypeCommandResult } from "../executions/AgentTerminal";
import type { BorderBackup } from "../executions/ExecutionStore";
import { CREATED_TERMINAL, SessionNameTakenError, type BackendSessionInfo, type CreateBackendSessionInput, type SessionBackend, type SessionBackendId } from "./session-backend";
import { daemonViewSizing, type DaemonPtyClient } from "../terminal/daemon-pty";

const run = promisify(execFile);

/** Ids the daemon hands out to terminals it names itself: `d` and 10 hex digits. */
const DAEMON_TERMINAL_ID = /^d[0-9a-f]{10}$/u;
/** Same rules as tmux session names (TmuxService), so a split's `<name>-<n>` fits either keeper. */
const SESSION_NAME = /^[\p{L}\p{N}\p{M}_-]{1,64}$/u;
/** Spread background probes across terminals even when a host is polled in batches. */
const PROCESS_INFO_TTL_MS = 15_000;
const PROCESS_INFO_JITTER_MS = 3_000;
const BACKGROUND_REFRESH_MS = 1_500;
const BACKGROUND_RETRIES = 2;

function idleAntigravity(terminal: TerminalInfo): boolean {
  return terminal.options?.["@moshi_agent"] === "antigravity" && terminal.options["@moshi_state"] === "idle";
}

const DEFAULT_COLUMNS = 80;
const DEFAULT_ROWS = 24;

/** The daemon as DaemonBackend uses it: DaemonManager, or a fake in tests. */
export type DaemonBackendClient = DaemonOpsClient & {
  onEvent?(listener: (event: DaemonEvent) => void): () => void;
  restart?(): Promise<void>;
  connectedTerminal?(target: string): Promise<ManagedTerminal | undefined>;
  listTerminals(options?: { target?: string; signal?: AbortSignal; snapshot?: boolean }): Promise<ManagedTerminal[]>;
  createTerminal(request: { name?: string; cwd?: string; cols: number; rows: number; command?: string; env?: Record<string, string> }): Promise<ManagedTerminal>;
};

/** The daemons of remote hosts (RemoteDaemonHosts), one per host. */
export interface RemoteDaemonClients {
  /** Whether to ask the host's daemon at all: its keeper is the daemon, or it lists daemon sessions. */
  wanted(host: HostRecord): boolean;
  /** The host's daemon (deployed and connected on first use). */
  client(host: HostRecord): DaemonBackendClient;
  /** Its terminals; empty while the daemon is still being deployed (that runs in the background). */
  list(host: HostRecord, signal?: AbortSignal): Promise<ManagedTerminal[]>;
  directoryExists(host: HostRecord, path: string): Promise<boolean>;
  gitRoot(host: HostRecord, cwd: string): Promise<string | undefined>;
}

export interface DaemonBackendOptions {
  /** Remote hosts whose sessions the Moshi daemon keeps there. */
  remote?: RemoteDaemonClients;
  /**
   * Whether to ask the daemon about `host` at all. The daemon runs only on this Mac; on it, asking
   * starts the daemon, so a Mac that keeps its sessions in tmux and has no daemon terminals leaves
   * it alone. Defaults to every local host.
   */
  wanted?: (host: HostRecord) => boolean;
  /** The OS user this Mac's host record names (`isLocalHost`); defaults to the user Moshi runs as. */
  localUser?: string;
  /** The program a new terminal runs instead of the plain login shell (Moshi's shell integration). */
  shellCommand?: (host: HostRecord) => Promise<string | undefined>;
  /** The Git root of a directory on this Mac; defaults to `git rev-parse --show-toplevel`. */
  gitRoot?: (cwd: string) => Promise<string | undefined>;
  /** Optional proxy environment variables injected into newly created local terminals. */
  localTerminalProxyEnv?: () => Record<string, string>;
  onChanged?: (hostId: string) => void;
  now?: () => number;
}

type ProcessFacts = {
  hostId: string;
  info?: ProcessInfo;
  expiresAt: number;
  revision?: number;
  refresh?: NodeJS.Timeout;
  retries?: number;
  pending?: Promise<ProcessInfo | undefined>;
};

/**
 * Sessions kept by the Moshi daemon on this Mac: each session is one daemon terminal, named like a
 * tmux session. The terminal id (`d0123456789`) is the "pane id" the Bot supervisor and the phone
 * see; its hook state lives in the terminal's options under tmux's option names (`@moshi_state`, …).
 * The checked writes and hook payloads are the daemon-side Agent operations (daemon-agent-ops).
 *
 * A remote host's daemon runs on that host (RemoteDaemonHosts deploys it and reaches it over ssh);
 * the same operations go to it.
 */
export class DaemonBackend implements SessionBackend {
  readonly id = "moshi" as const;
  private disposed = false;
  private readonly cache = new Map<string, PaneHookState[]>();
  private readonly paneReads = new Map<string, { config: string; result: Promise<PaneHookState[]> }>();
  private readonly subscriptions = new Map<string, { client: DaemonBackendClient; dispose: () => void }>();
  private readonly revisions = new Map<string, number>();
  private readonly pushes = new Map<string, Map<string, { revision: number; event: Extract<DaemonEvent, { event: "options" | "programStatus" | "subagents" }> }>>();
  private readonly terminalsByHost = new Map<string, Map<string, ManagedTerminal>>();
  private readonly processFacts = new Map<string, ProcessFacts>();
  private readonly processReads = new Map<string, { client: DaemonBackendClient; revision: number; result: Promise<ProcessInfo> }>();
  private readonly creating = new WeakMap<DaemonBackendClient, Map<string, Promise<unknown>>>();
  private readonly wanted: (host: HostRecord) => boolean;
  private readonly localUser: string | undefined;
  private readonly now: () => number;

  constructor(
    private readonly client: DaemonBackendClient,
    private readonly options: DaemonBackendOptions = {},
  ) {
    this.localUser = options.localUser ?? currentLocalUser();
    this.wanted = options.wanted ?? ((host) => this.isLocal(host));
    this.now = options.now ?? Date.now;
  }

  /** This Mac as the user Moshi runs as: its daemon runs here, without ssh. */
  isLocal(host: LocalHostFields): boolean {
    return isLocalHost(host, this.localUser);
  }

  serves(host: HostRecord): boolean {
    return this.isLocal(host) ? this.wanted(host) : (this.options.remote?.wanted(host) ?? false);
  }

  private remote(host: HostRecord): RemoteDaemonClients {
    if (!this.options.remote) throw new Error("远程主机暂不支持后台进程会话");
    void host;
    return this.options.remote;
  }

  /** The daemon client of a host: this Mac's daemon, or the host's own over ssh. */
  clientFor(host: HostRecord): DaemonBackendClient {
    return this.isLocal(host) ? this.client : this.remote(host).client(host);
  }

  dispose(): void {
    this.disposed = true;
    for (const subscription of this.subscriptions.values()) subscription.dispose();
    this.subscriptions.clear();
    this.cache.clear();
    this.paneReads.clear();
    this.revisions.clear();
    this.terminalsByHost.clear();
    this.pushes.clear();
    for (const entry of this.processFacts.values()) clearTimeout(entry.refresh);
    this.processFacts.clear();
    this.processReads.clear();
  }

  private watch(host: HostRecord): void {
    const client = this.clientFor(host);
    const previous = this.subscriptions.get(host.id);
    if (previous?.client === client) return;
    previous?.dispose();
    const dispose = client.onEvent?.((event) => {
      if (event.event !== "options" && event.event !== "programStatus" && event.event !== "subagents") return;
      const revision = (this.revisions.get(host.id) ?? 0) + 1;
      this.revisions.set(host.id, revision);
      const pushes = this.pushes.get(host.id) ?? new Map();
      pushes.set(`${event.sessionId}:${event.event}`, { revision, event });
      this.pushes.set(host.id, pushes);
      const terminal = this.terminalsByHost.get(host.id)?.get(event.sessionId);
      if (!terminal) return;
      if (event.event === "options") terminal.options = event.options;
      else if (event.event === "programStatus") terminal.programStatus = event.programStatus;
      else terminal.subagents = event.subagents.length > 0 ? event.subagents : undefined;
      terminal.observedAtMs = event.event === "subagents" ? event.observedAtMs ?? terminal.observedAtMs
        : event.event === "programStatus" ? event.programStatus?.observedAt : Number(event.options["@moshi_ts"]) * 1000 || terminal.observedAtMs;
      const entry = this.processFacts.get(`${host.id}\0${terminal.id}`);
      this.updateCachedPane(host.id, terminal, entry?.info);
      this.options.onChanged?.(host.id);
      // A hook often accompanies a foreground process change; refresh without delaying status.
      if (entry) {
        entry.expiresAt = Number.NEGATIVE_INFINITY;
        entry.revision = (entry.revision ?? 0) + 1;
        if (event.event !== "programStatus") entry.retries = idleAntigravity(terminal) ? BACKGROUND_RETRIES : 0;
      }
      void this.facts(host.id, client, terminal.id);
    }) ?? (() => {});
    this.subscriptions.set(host.id, { client, dispose });
  }

  private updateCachedPane(hostId: string, terminal: ManagedTerminal, info: ProcessInfo | undefined): void {
    const pane = paneState(terminal, info);
    const panes = this.cache.get(hostId) ?? [];
    this.cache.set(hostId, [...panes.filter((value) => value.paneId !== pane.paneId), pane]);
  }

  private async terminals(host: HostRecord, signal?: AbortSignal): Promise<ManagedTerminal[]> {
    if (this.disposed || !this.serves(host)) return [];
    this.watch(host);
    // A remote host lists nothing while its daemon is being deployed, rather than holding the sync.
    return this.isLocal(host) ? this.client.listTerminals({ signal, snapshot: !!signal }) : this.remote(host).list(host, signal);
  }

  /** The id of the daemon terminal a session target (an id or a session name) names. */
  async terminalId(host: HostRecord, target: string): Promise<string> {
    return (await this.terminal(host, target)).id;
  }

  /** The terminal a target names: its id, or the session name. */
  private async terminal(host: HostRecord, target: string): Promise<ManagedTerminal> {
    const client = this.clientFor(host);
    if (this.isTerminalId(target) || !this.isLocal(host)) {
      const connected = await client.connectedTerminal?.(target);
      if (connected) return connected;
    }
    const terminals = await client.listTerminals({ target });
    const found = terminals.find((terminal) => terminal.id === target) ?? terminals.find((terminal) => terminal.name === target);
    if (!found) throw new TerminalSessionEndedError(`后台进程会话“${target}”已不存在`);
    return found;
  }

  // ------------------------------------------------------------------ sessions

  async listSessions(host: HostRecord, signal?: AbortSignal): Promise<BackendSessionInfo[]> {
    const terminals = await this.terminals(host, signal);
    const counts = new Map<string, number>();
    for (const { name } of terminals) counts.set(name, (counts.get(name) ?? 0) + 1);
    const seen = new Set<string>();
    return terminals.map((terminal) => {
      const info = sessionInfo(terminal);
      if ((counts.get(terminal.name) ?? 0) < 2) return info;
      info.nameCollision = seen.has(terminal.name) ? "secondary" : "primary";
      seen.add(terminal.name);
      return info;
    });
  }

  async createSession(host: HostRecord, input: CreateBackendSessionInput): Promise<BackendSessionInfo> {
    if (input.hostId !== host.id) throw new Error("Session host does not match");
    if (typeof input.name !== "string" || !SESSION_NAME.test(input.name)) {
      throw new Error("会话名只能包含文字、数字、_ 和 -");
    }
    const client = this.clientFor(host);
    let queue = this.creating.get(client);
    if (!queue) this.creating.set(client, queue = new Map());
    const previous = queue.get(input.name) ?? Promise.resolve();
    const created = previous.then(() => this.createNamedSession(client, host, input));
    const settled = created.catch(() => undefined);
    queue.set(input.name, settled);
    try {
      return await created;
    } finally {
      if (queue.get(input.name) === settled) queue.delete(input.name);
    }
  }

  private async createNamedSession(client: DaemonBackendClient, host: HostRecord, input: CreateBackendSessionInput): Promise<BackendSessionInfo> {
    const local = this.isLocal(host);
    const existing = (await client.listTerminals()).find((terminal) => terminal.name === input.name);
    if (existing) {
      if (input.exclusive) throw new SessionNameTakenError(input.name);
      return sessionInfo(existing);
    }
    const cwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : undefined;
    if (cwd) {
      // The same words as tmux's error: a split retries without a directory on it.
      const isDirectory = local
        ? await stat(cwd).then((entry) => entry.isDirectory(), () => false)
        : await this.remote(host).directoryExists(host, cwd).catch(() => false);
      const absoluteCwd = local ? isAbsolute(cwd) : cwd.startsWith("/");
      if (!absoluteCwd || !isDirectory) throw new Error(`daemon initial directory does not exist or is not accessible: ${cwd}`);
    }
    const command = await this.options.shellCommand?.(host).catch(() => undefined);
    // A remote terminal without a directory starts in the daemon's home there.
    const startDirectory = cwd ?? (local ? homedir() : undefined);
    const localProxyEnv = local ? this.options.localTerminalProxyEnv?.() ?? {} : {};
    const mergedEnv = {
      ...localProxyEnv,
      ...(input.launchEnv ? privateLaunchEnvironment(input.launchEnv) : {}),
    };
    const created = await client.createTerminal({
      name: input.name,
      ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
      ...(startDirectory ? { cwd: startDirectory } : {}),
      cols: DEFAULT_COLUMNS,
      rows: DEFAULT_ROWS,
      ...(command ? { command } : {}),
    });
    const session = sessionInfo(created);
    if (input.exclusive) {
      // This private creation receipt survives shell-ready polling and
      // busy retries. A later lookup by session name could identify a new PTY.
      const pin = identityOf(created) ?? client.terminalIdentity?.(created.id);
      if (client.terminalIdentity && (!pin || pin.pid !== created.pid)) throw staleTerminal();
      if (pin) session[CREATED_TERMINAL] = pin;
    }
    return session;
  }

  async restartDaemon(host: HostRecord): Promise<void> {
    if (!this.serves(host)) throw new Error("Daemon restart unavailable");
    const client = this.clientFor(host);
    if (!client.restart) throw new Error("Daemon restart unavailable");
    await client.restart();
    this.forgetPanes(host.id);
  }

  async killSession(host: HostRecord, name: string, created?: TerminalPin): Promise<void> {
    const client = this.clientFor(host);
    const pin = created ?? client.terminalIdentity?.(name) ?? await client.pinKnownTerminal?.(name);
    const terminal = await this.terminal(host, name);
    const expected = pin ?? client.terminalIdentity?.(terminal.id);
    if (client.terminalIdentity && (!expected || expected.id !== terminal.id || expected.pid !== terminal.pid ||
        (terminal.daemon?.lineageId && !matchesPin(expected, identityOf(terminal))))) throw staleTerminal();
    await client.request("kill", { id: terminal.id }, ...pinArgs(expected));
    this.forgetProcess(`${host.id}\0${terminal.id}`);
  }

  async sessionName(host: HostRecord, target: string): Promise<string> {
    return (await this.terminal(host, target)).name;
  }

  // ------------------------------------------------------------------ terminals and hook state

  /**
   * One `list` round trip; the foreground program and directory come from a per-terminal cache
   * refreshed in the background (the Bot supervisor asks every second).
   */
  panes(host: HostRecord, signal?: AbortSignal): Promise<PaneHookState[]> {
    if (this.disposed) return Promise.resolve([]);
    signal?.throwIfAborted();
    if (signal) return this.readPanes(host, signal);
    const config = JSON.stringify(host);
    const pending = this.paneReads.get(host.id);
    if (pending?.config === config) return pending.result;
    if (pending) this.forgetPanes(host.id);
    const result = this.readPanes(host).finally(() => {
      if (this.paneReads.get(host.id)?.result === result) this.paneReads.delete(host.id);
    });
    this.paneReads.set(host.id, { config, result });
    return result;
  }

  async inputPane(host: HostRecord, target: string): Promise<PaneHookState> {
    // The terminal's options already carry the hook state and sequence needed
    // by guardedSendText. Process metadata is only for display.
    return paneState(await this.terminal(host, target), undefined);
  }

  private async readPanes(host: HostRecord, signal?: AbortSignal): Promise<PaneHookState[]> {
    if (!this.serves(host)) {
      this.forgetPanes(host.id);
      return [];
    }
    const revision = this.revisions.get(host.id) ?? 0;
    const listing = this.terminals(host, signal);
    const subscription = this.subscriptions.get(host.id);
    const terminals = await listing;
    signal?.throwIfAborted();
    if (this.subscriptions.get(host.id) !== subscription) return [];
    const live = new Set(terminals.map((terminal) => terminal.id));
    const byId = new Map(terminals.map((terminal) => [terminal.id, terminal]));
    for (const [key, push] of this.pushes.get(host.id) ?? []) {
      if (push.revision <= revision) { this.pushes.get(host.id)?.delete(key); continue; }
      const terminal = byId.get(push.event.sessionId);
      if (!terminal) continue;
      if (push.event.event === "options") terminal.options = push.event.options;
      else if (push.event.event === "programStatus") terminal.programStatus = push.event.programStatus;
      else {
        terminal.subagents = push.event.subagents.length > 0 ? push.event.subagents : undefined;
        terminal.observedAtMs = push.event.observedAtMs ?? terminal.observedAtMs;
      }
    }
    // A reconnect or a missed options push can deliver Stop only in the next list.
    const previous = this.terminalsByHost.get(host.id);
    for (const terminal of terminals) {
      const old = previous?.get(terminal.id);
      if (old && (old.pid !== terminal.pid || old.createdAtMs !== terminal.createdAtMs
        || idleAntigravity(terminal) !== idleAntigravity(old)
        || (idleAntigravity(terminal) && old.options?.["@moshi_seq"] !== terminal.options?.["@moshi_seq"]))) {
        this.forgetProcess(`${host.id}\0${terminal.id}`);
      }
    }
    // Publish the identities before processInfo yields so first-list pushes have a target.
    this.terminalsByHost.set(host.id, byId);
    for (const [id, entry] of this.processFacts) if (entry.hostId === host.id && !live.has(id.slice(host.id.length + 1))) this.forgetProcess(id);
    const client = terminals.length > 0 ? this.clientFor(host) : null;
    const reads = terminals.map((terminal) => this.facts(host.id, client!, terminal.id));
    // Sidebar availability does not depend on background process metadata.
    const facts = signal ? [] : await Promise.all(reads);
    signal?.throwIfAborted();
    const panes = terminals.map((terminal, index) => paneState(terminal, this.processFacts.get(`${host.id}\0${terminal.id}`)?.info ?? facts[index]));
    // Forget/dispose can happen while a process request is pending.
    if (this.terminalsByHost.get(host.id) !== byId) return this.cache.get(host.id) ?? [];
    this.cache.set(host.id, panes);
    return panes;
  }

  private forgetProcess(key: string): void {
    clearTimeout(this.processFacts.get(key)?.refresh);
    this.processFacts.delete(key);
    this.processReads.delete(key);
  }

  /** Direct reads need fresh facts, but can join any outstanding probe for this terminal. */
  private readProcess(hostId: string, client: DaemonBackendClient, id: string): Promise<ProcessInfo> {
    const key = `${hostId}\0${id}`;
    const pending = this.processReads.get(key);
    if (pending?.client === client) return pending.result;
    const result = client.request("processInfo", { id }).finally(() => {
      if (this.processReads.get(key)?.result === result) this.processReads.delete(key);
    });
    this.processReads.set(key, { client, revision: this.processFacts.get(key)?.revision ?? 0, result });
    return result;
  }

  /**
   * Cached process facts; the first read of a terminal waits, later ones refresh behind the answer.
   * A failed read is never cached: the first one is retried at once (without facts the foreground
   * program is unknown and a Bot takeover fails), and after a failure the next call asks again.
   */
  private async facts(hostId: string, client: DaemonBackendClient, id: string): Promise<ProcessInfo | undefined> {
    const key = `${hostId}\0${id}`;
    const entry: ProcessFacts = this.processFacts.get(key) ?? { hostId, expiresAt: Number.NEGATIVE_INFINITY };
    this.processFacts.set(key, entry);
    const remaining = entry.expiresAt - this.now();
    if (!entry.pending && remaining <= 0) {
      clearTimeout(entry.refresh);
      entry.refresh = undefined;
      // A direct read joined here may have started before the latest hook.
      const active = this.processReads.get(key);
      const revision = active?.client === client ? active.revision : entry.revision ?? 0;
      const read = () => this.readProcess(hostId, client, id);
      const schedule = (delay: number) => {
        entry.expiresAt = this.now() + delay;
        entry.refresh = setTimeout(() => {
          entry.refresh = undefined;
          if (this.processFacts.get(key) !== entry) return;
          entry.expiresAt = Number.NEGATIVE_INFINITY;
          void this.facts(hostId, client, id);
        }, delay).unref();
      };
      // Stop can beat transcript flush, the 500ms native snapshot, or another
      // terminal's bounded Brain reader. Retry twice, never poll empty panes forever.
      const retry = (terminal: TerminalInfo | undefined) => {
        if (!terminal || !idleAntigravity(terminal) || !entry.retries) return false;
        schedule(BACKGROUND_REFRESH_MS * (BACKGROUND_RETRIES - entry.retries + 1));
        entry.retries--;
        return true;
      };
      const initial = this.terminalsByHost.get(hostId)?.get(id);
      if (entry.retries === undefined && initial?.options?.["@moshi_event"] === "Stop" && idleAntigravity(initial)) entry.retries = BACKGROUND_RETRIES;
      entry.pending = read().catch((error: unknown) => {
        if (entry.info || this.processFacts.get(key) !== entry) throw error;
        return read();
      }).then(
        (info) => {
          if (this.processFacts.get(key) !== entry) return undefined;
          // A push invalidates probes started before it; only the queued fresh read may publish.
          if ((entry.revision ?? 0) !== revision) return entry.info;
          const changed = entry.info ? (entry.info.pid !== info.pid || entry.info.foreground !== info.foreground || entry.info.cwd !== info.cwd
            || JSON.stringify(entry.info.nestedAgents ?? []) !== JSON.stringify(info.nestedAgents ?? []))
            : this.cache.get(hostId)?.some((pane) => pane.paneId === id);
          entry.info = info;
          const terminal = this.terminalsByHost.get(hostId)?.get(id);
          if (changed && terminal && this.processFacts.get(key) === entry) {
            this.updateCachedPane(hostId, terminal, info);
            this.options.onChanged?.(hostId);
          }
          if ((entry.revision ?? 0) !== revision || this.processFacts.get(key) !== entry) return info;
          // A process-tree child may exit without any hook, including under Claude and Codex.
          if (terminal && terminal.pid === info.pid && terminal.options?.["@moshi_state"] === "idle" && info.nestedAgents?.length) {
            entry.retries = 0;
            schedule(BACKGROUND_REFRESH_MS);
          } else if (!retry(terminal)) {
            entry.expiresAt = this.now() + PROCESS_INFO_TTL_MS + Math.floor(Math.random() * PROCESS_INFO_JITTER_MS);
          }
          return info;
        },
        () => {
          const terminal = this.terminalsByHost.get(hostId)?.get(id);
          if (this.processFacts.get(key) !== entry || (entry.revision ?? 0) !== revision) return entry.info;
          retry(terminal);
          if (terminal?.options?.["@moshi_state"] === "idle" && entry.info?.nestedAgents?.length) {
            entry.info = { ...entry.info, nestedAgents: undefined };
            this.updateCachedPane(hostId, terminal, entry.info);
            this.options.onChanged?.(hostId);
          }
          return entry.info;
        },
      ).finally(() => {
        entry.pending = undefined;
        if (this.processFacts.get(key) === entry && (entry.revision ?? 0) !== revision) void this.facts(hostId, client, id);
      });
    } else if (!entry.pending && !entry.refresh && remaining <= 5_000) {
      // A five-second host poll would otherwise round all 15–18s deadlines up
      // to the same tick. Arm only when polled near expiry, never periodically.
      entry.refresh = setTimeout(() => {
        entry.refresh = undefined;
        if (this.processFacts.get(key) === entry) void this.facts(hostId, client, id);
      }, remaining).unref();
    }
    if (entry.info) return entry.info;
    return entry.pending ?? entry.info;
  }

  cachedPanes(hostId: string): PaneHookState[] | undefined {
    return this.cache.get(hostId);
  }

  forgetPanes(hostId: string): void {
    this.paneReads.delete(hostId);
    this.revisions.delete(hostId);
    this.cache.delete(hostId);
    this.terminalsByHost.delete(hostId);
    this.pushes.delete(hostId);
    this.subscriptions.get(hostId)?.dispose();
    this.subscriptions.delete(hostId);
    for (const [id, facts] of this.processFacts) if (facts.hostId === hostId) this.forgetProcess(id);
    for (const key of this.processReads.keys()) if (key.startsWith(`${hostId}\0`)) this.processReads.delete(key);
  }

  retainHosts(hostIds: ReadonlySet<string>): void {
    for (const hostId of this.subscriptions.keys()) if (!hostIds.has(hostId)) this.forgetPanes(hostId);
  }

  resolveTarget(panes: readonly PaneHookState[], target: string, backend?: SessionBackendId): PaneHookState | undefined {
    if (backend !== undefined && backend !== this.id) return undefined;
    const own = panes.filter((pane) => this.isTerminalId(pane.paneId));
    return own.find((pane) => pane.paneId === target) ?? own.find((pane) => pane.sessionName === target);
  }

  isTerminalId(value: string): boolean {
    return DAEMON_TERMINAL_ID.test(value);
  }

  stateKey(paneId: string): string {
    return agentOps.daemonStateKey(this.requireId(paneId));
  }

  // ------------------------------------------------------------------ attaching

  attachCommand(): string {
    throw new Error("后台进程会话不经 ssh 连接");
  }

  private viewSizing(host: HostRecord) {
    // Attached views share the host's DaemonManager, which also handles resize notifications.
    return daemonViewSizing(this.clientFor(host) as DaemonBackendClient & Pick<DaemonPtyClient, "notify">);
  }

  /**
   * A desktop view (connection `clientKey`) claims or gives up sizing its daemon terminal, as a
   * tmux client does (TmuxClientSizing); DaemonViewSizing applies it. False while the view is not
   * open (yet).
   */
  async setClientSize(host: HostRecord, clientKey: string, claim: boolean): Promise<boolean> {
    return this.viewSizing(host).claim(clientKey, claim);
  }

  async forgetClient(host: HostRecord, clientKey: string): Promise<void> {
    this.viewSizing(host).forget(clientKey);
  }

  hasPendingInput(host: HostRecord, paneId: string): boolean {
    return this.viewSizing(host).hasPendingInput(this.requireId(paneId));
  }

  // ------------------------------------------------------------------ screen and history

  async capture(host: HostRecord, paneId: string, options: { escapes?: boolean; lines?: number } = {}): Promise<string> {
    return this.captureText(host, this.requireId(paneId), options.lines ?? 60, options.escapes);
  }

  async captureNormalScreen(host: HostRecord, paneId: string, options: { lines?: number } = {}): Promise<string | null | undefined> {
    const historyLines = options.lines ?? 40;
    const snapshot = await this.clientFor(host).request("snapshot", {
      id: this.requireId(paneId),
      scrollbackRows: historyLines,
    });
    if (!snapshot.modes?.alternateScreen) return;
    if (!snapshot.scrollbackAnsi) return "";

    // Replay cursor movement and erases so the saved rows match the daemon's live capture after exit.
    const cols = Number.isFinite(snapshot.cols) ? Math.trunc(snapshot.cols) : DEFAULT_COLUMNS;
    const rows = Number.isFinite(snapshot.rows) ? Math.trunc(snapshot.rows) : DEFAULT_ROWS;
    const emulator = new HeadlessEmulator({
      cols: Math.max(1, Math.min(cols, 1_000)),
      rows: Math.max(1, Math.min(rows, 500)),
      scrollback: Math.max(historyLines, 100),
    });
    try {
      await emulator.write(snapshot.scrollbackAnsi);
      return capturePane(emulator.xterm, { historyLines });
    } finally {
      emulator.dispose();
    }
  }

  async captureHistory(host: HostRecord, target: string): Promise<string> {
    return this.captureLines(host, target, 20_000);
  }

  async captureContext(host: HostRecord, target: string): Promise<string> {
    return (await this.captureLines(host, target, 200)).slice(-16_000);
  }

  async captureRecent(host: HostRecord, target: string, lines: number): Promise<string> {
    return this.captureLines(host, target, Math.min(Math.max(Math.trunc(lines), 1), 2_000));
  }

  private async captureLines(host: HostRecord, target: string, lines: number): Promise<string> {
    const terminal = await this.terminal(host, target);
    return this.captureText(host, terminal.id, lines);
  }

  /** Bot reads use the owning daemon even if there is no terminal view or stream attachment. */
  private async captureText(host: HostRecord, id: string, historyLines: number, escapes?: boolean): Promise<string> {
    const result = await this.clientFor(host).request("capture", {
      id,
      historyLines,
      ...(escapes ? { escapes: true } : {}),
    });
    return result.text;
  }

  /** Codex's full-screen transcript without mouse reporting scrolls with PageUp/PageDown. */
  async needsPageWheel(host: HostRecord, target: string): Promise<boolean> {
    const terminal = await this.terminal(host, target);
    if (!terminal.alternateScreen || terminal.mouseTracking) return false;
    const info = await this.readProcess(host.id, this.clientFor(host), terminal.id);
    return info.foreground === "codex";
  }

  async currentProjectPath(host: HostRecord, target: string): Promise<{ cwd: string; projectPath: string }> {
    const terminal = await this.terminal(host, target);
    const info = await this.readProcess(host.id, this.clientFor(host), terminal.id).catch(() => undefined);
    const cwd = absolutePath(info?.cwd) ?? absolutePath(terminal.oscCwd);
    if (!cwd) throw new Error("无法读取后台进程会话的工作目录。");
    const lookup = this.isLocal(host) ? (this.options.gitRoot ?? gitRoot) : (dir: string) => this.remote(host).gitRoot(host, dir);
    const root = absolutePath(await lookup(cwd).catch(() => undefined));
    return { cwd, projectPath: root && (root === "/" || cwd === root || cwd.startsWith(`${root}/`)) ? root : cwd };
  }

  // ------------------------------------------------------------------ checked writes (daemon-agent-ops)

  async sendText(host: HostRecord, paneId: string, text: string, expectSeq: number, options?: { mark?: boolean; identity?: DaemonTerminalIdentity; terminal?: TerminalPin }): Promise<SendResult> {
    return agentOps.guardedSendText(this.clientFor(host), this.requireId(paneId), text, expectSeq, options);
  }

  async startAgent(host: HostRecord, paneId: string, agent: ResumableAgent, model?: string): Promise<StartAgentResult> {
    return agentOps.startAgent(this.clientFor(host), this.requireId(paneId), agent, model);
  }

  async pasteText(host: HostRecord, paneId: string, text: string): Promise<PasteResult> {
    return agentOps.guardedPaste(this.clientFor(host), this.requireId(paneId), text);
  }

  async sendEof(host: HostRecord, paneId: string, expectedCommand: string): Promise<TypeCommandResult> {
    const id = this.requireId(paneId);
    const result = await agentOps.sendEof(this.clientFor(host), id, expectedCommand);
    if (result === "sent") this.invalidateForeground(host, id);
    return result;
  }

  async sendCancel(host: HostRecord, paneId: string): Promise<"sent" | "copy_mode"> {
    const id = this.requireId(paneId);
    const reply = await this.clientFor(host).request("write", { id, data: "\x03", waitForWrite: true });
    if (reply?.written !== true || reply.accepted === false || reply.flushed === false) {
      throw new Error("Terminal cancel was not confirmed");
    }
    return "sent";
  }

  async typeCommand(host: HostRecord, paneId: string, command: string, launch?: NotedLaunch, expected?: TerminalPin): Promise<TypeCommandResult> {
    const id = this.requireId(paneId);
    const result = await agentOps.typeCommand(this.clientFor(host), id, command, launch, ...pinArgs(expected));
    if (result === "sent") this.invalidateForeground(host, id);
    return result;
  }

  // A list or process probe already in flight may still report the foreground before EOF or launch.
  private invalidateForeground(host: HostRecord, id: string): void {
    this.forgetProcess(`${host.id}\0${id}`);
    this.paneReads.delete(host.id);
  }

  async getForegroundCommand(terminalId: string, options?: { fresh?: boolean; host?: HostRecord }): Promise<string | undefined> {
    const id = this.requireId(terminalId);
    const client = options?.host ? this.clientFor(options.host) : this.client;
    if (!options?.fresh) {
      const hostId = options?.host?.id ?? [...this.subscriptions].find(([, sub]) => sub.client === client)?.[0];
      if (hostId) return (await this.facts(hostId, client, id))?.foreground;
    }
    // readProcess coalesces in-flight probes, including ones that predate the launch.
    return (await client.request("processInfo", { id })).foreground;
  }

  async shellPromptReady(host: HostRecord, paneId: string): Promise<"ready" | "waiting" | "unsupported"> {
    const id = this.requireId(paneId);
    const terminals = await this.terminals(host);
    const terminal = terminals.find((candidate) => candidate.id === id);
    if (!terminal || terminal.shellPromptReady === undefined) return "unsupported";
    if (!terminal.shellPromptReady) return "waiting";
    const now = terminal.daemonNowMs ?? terminal.observedAtMs ?? this.now();
    return now - terminal.lastActivityAtMs >= 150 ? "ready" : "waiting";
  }

  async sendApprovalKey(host: HostRecord, paneId: string, key: string, permissionSeq: string, workingSeq?: number, identity?: DaemonTerminalIdentity): Promise<"sent" | "stale" | "copy_mode"> {
    return agentOps.guardedApprovalKey(this.clientFor(host), this.requireId(paneId), key, permissionSeq, workingSeq, ...(identity ? [identity] as const : []));
  }

  async sendChoiceKeys(host: HostRecord, paneId: string, keys: readonly ChoiceKey[], state: ChoicePaneState, seq: number, identity?: DaemonTerminalIdentity): Promise<"sent" | "stale" | "copy_mode"> {
    return agentOps.guardedChoiceKeys(this.clientFor(host), this.requireId(paneId), keys, state, seq, ...(identity ? [identity] as const : []));
  }

  async readPayload(host: HostRecord, paneId: string, kind: "stop" | "permission"): Promise<Record<string, unknown> | undefined> {
    return agentOps.readPayload(this.clientFor(host), this.requireId(paneId), kind);
  }

  async markIdle(host: HostRecord, paneId: string, event: string, expectSeq: number): Promise<boolean> {
    return agentOps.markIdle(this.clientFor(host), this.requireId(paneId), event, expectSeq);
  }

  async markState(host: HostRecord, paneId: string, state: "idle" | "working", event: string, expectSeq: number): Promise<boolean> {
    return agentOps.markState(this.clientFor(host), this.requireId(paneId), state, event, expectSeq);
  }

  /** A daemon terminal has no tmux border to mark a takeover with. */
  async setBorder(): Promise<BorderBackup> {
    return { windowStatus: "", paneFormat: "" };
  }

  async restoreBorder(): Promise<void> {
    // Nothing was changed.
  }

  private requireId(paneId: string): string {
    if (!this.isTerminalId(paneId)) throw new Error("Invalid daemon terminal id");
    return paneId;
  }
}

function sessionInfo(terminal: TerminalInfo): BackendSessionInfo {
  return {
    name: terminal.name,
    backend: "moshi",
    terminalId: terminal.id,
    windows: 1,
    attachedClients: terminal.attachedClients,
    ...isoTime("createdAt", terminal.createdAtMs),
    ...isoTime("lastActivityAt", terminal.lastActivityAtMs),
    ...(terminal.oscCwd?.startsWith("/") ? { cwd: terminal.oscCwd } : {}),
  };
}

function isoTime<K extends "createdAt" | "lastActivityAt">(key: K, ms: number): Partial<Record<K, string>> {
  return Number.isFinite(ms) && ms > 0 ? ({ [key]: new Date(ms).toISOString() } as Record<K, string>) : {};
}

/** A daemon terminal as a tmux `list-panes` row with Moshi's pane options (pane-state.ts). */
export function paneState(terminal: TerminalInfo, info: ProcessInfo | undefined): PaneHookState {
  const options = terminal.options ?? {};
  const state = options["@moshi_state"];
  const agent = options["@moshi_agent"];
  const ts = Number(options["@moshi_ts"]);
  const permissionSeq = Number(options["@moshi_permseq"]);
  const detail = (options["@moshi_detail"] ?? "").replace(/\s+/gu, " ").trim();
  const nested = info?.pid === terminal.pid ? info?.nestedAgents : undefined;
  const subagents = mergeSessionSubagents(terminal.subagents, terminal.programStatus,
    idleAntigravity(terminal) ? nested : nested?.filter(item => item.agent !== "antigravity" || !/^task-\d+$/u.test(item.command ?? "")),
    terminal.observedAtMs);
  return {
    paneId: terminal.id,
    ...(terminal.observedAtMs !== undefined ? { observedAtMs: terminal.observedAtMs } : {}),
    sessionName: terminal.name,
    windowIndex: 0,
    paneIndex: 0,
    active: true,
    windowActive: true,
    currentCommand: info?.foreground ?? "",
    currentPath: absolutePath(info?.cwd) ?? absolutePath(terminal.oscCwd) ?? "",
    ...(isPaneState(state) ? { state } : {}),
    ...(isResumableAgent(agent) ? { agent } : {}),
    ...(options["@moshi_event"] ? { event: options["@moshi_event"] } : {}),
    seq: Number(options["@moshi_seq"]) || 0,
    ...(Number.isFinite(terminal.createdAtMs) && terminal.createdAtMs > 0 ? { createdAtMs: terminal.createdAtMs } : {}),
    ...(ts > 0 ? { updatedAt: ts } : {}),
    ...(permissionSeq > 0 ? { permissionSeq } : {}),
    ...(terminal.pid > 0 ? { panePid: terminal.pid } : {}),
    ...(terminal.daemon ? { daemon: terminal.daemon } : {}),
    ...(terminal.programStatus ? { programStatus: terminal.programStatus } : {}),
    ...(subagents.length > 0 ? { subagents } : {}),
    ...(detail ? { detail } : {}),
  };
}

function isPaneState(value: string | undefined): value is PaneAgentState {
  return value === "idle" || value === "working" || value === "waiting_permission" || value === "ended";
}

function absolutePath(value: string | null | undefined): string | undefined {
  const path = value?.replace(/\r?\n$/u, "");
  return path && (path.startsWith("/") || isAbsolute(path)) && path.length <= 4_096 && !/[\x00-\x1f\x7f]/u.test(path) ? path : undefined;
}

async function gitRoot(cwd: string): Promise<string | undefined> {
  const { stdout } = await run("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { timeout: 8_000 });
  return stdout.trim() || undefined;
}
