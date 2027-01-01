import { waitWithSignal } from "../wait-with-signal";
import { agentOfProcess } from "../../shared/agent-catalog";
import type { HostRecord, SessionDirectories, SessionRecord } from "../../shared/contracts";
import type { DaemonTerminalIdentity, PaneHookState, HostHookStatus } from "../../shared/hook-contracts";
import type {
  AgentTerminal,
  ChoiceKey,
  ChoicePaneState,
  PasteResult,
  SendResult,
  StartAgentResult,
} from "../executions/AgentTerminal";
import type { BorderBackup } from "../executions/ExecutionStore";
import { applyTerminalState } from "../hooks/pane-state";
import { withoutGuessedTurnState } from "../../shared/session-turn-state";
import { hostSessionKeeper, listedSessionTarget } from "../../shared/session-keeper";
import { currentLocalUser } from "../local-user";
import { startInWorktree } from "../worktrees/worktree-guard";
import { sessionBackendId, SessionNameTakenError, sessionTarget, type BackendSessionInfo, type CreateBackendSessionInput, type SessionBackend, type SessionBackendId } from "./session-backend";
import type { TmuxHostProbe } from "./TmuxService";

type PaneLookup = (target: string) => PaneHookState | undefined;
type TmuxProbeBackend = SessionBackend & {
  listSessionsAndPanes(host: HostRecord, signal?: AbortSignal): Promise<TmuxHostProbe>;
};

/** One host and one synchronous batch. A later refresh may replace panes or change the focused window. */
function batchPaneLookup(hostId: string) {
  const lookups = new Map<SessionBackend, PaneLookup | undefined>();
  return (backend: SessionBackend): PaneLookup | undefined => {
    if (!lookups.has(backend)) {
      const panes = backend.cachedPanes(hostId);
      lookups.set(backend, panes && indexPanes(backend, panes));
    }
    return lookups.get(backend);
  };
}

function indexPanes(backend: SessionBackend, panes: readonly PaneHookState[]): PaneLookup {
  const byId = new Map<string, PaneHookState>();
  const groups = new Map<string, PaneHookState[]>();
  const add = (name: string, pane: PaneHookState) => {
    const group = groups.get(name);
    if (group) group.push(pane);
    else groups.set(name, [pane]);
  };
  for (const pane of panes) {
    if (!backend.isTerminalId(pane.paneId)) continue;
    if (!byId.has(pane.paneId)) byId.set(pane.paneId, pane);
    add(pane.sessionName, pane);
    if (backend.id === "tmux") {
      const window = `${pane.sessionName}:${pane.windowIndex}`;
      add(window, pane);
      add(`${window}.${pane.paneIndex}`, pane);
    }
  }
  const resolved = new Map<string, PaneHookState | undefined>();
  return (target) => {
    const exact = byId.get(target);
    if (exact) return exact;
    // paneForTarget treats numeric window and pane suffixes such as :01.02 as :1.2.
    const key = backend.id === "tmux" ? target.replace(/:(\d+)(?:\.(\d+))?$/u,
      (_, window, pane) => `:${Number(window)}${pane === undefined ? "" : `.${Number(pane)}`}`) : target;
    const group = groups.get(key);
    if (!group) return undefined;
    // Keep the backend's focus, hook and name-collision rules. Resolve each group at most once.
    if (!resolved.has(key)) resolved.set(key, backend.resolveTarget(group, target, backend.id));
    return resolved.get(key);
  };
}

/**
 * The session backends Moshi runs with, and which one to use:
 * - for a session record: `forSession` (by its provider, see `sessionBackendId`);
 * - for a host-level action with no session yet (list, create, host probe): `forHost`;
 * - for a terminal id from a pane listing: `forTerminal`.
 *
 * It is also an AgentTerminal over all of them, so the Bot supervisor and the phone keep working
 * with terminal ids alone: every pane operation goes to the backend that owns the id.
 */
export class SessionBackends implements AgentTerminal {
  private readonly backends: readonly SessionBackend[];
  private readonly hookStatuses = new Map<string, { status: HostHookStatus; at: number; sequences: Map<string, number> }>();

  private readonly localUser: string | undefined;

  /** `localUser`: the OS user this Mac's host record names (`isLocalHost`); defaults to Moshi's own. */
  constructor(backends: readonly SessionBackend[], options: { localUser?: string } = {}) {
    this.localUser = options.localUser ?? currentLocalUser();
    if (backends.length === 0) throw new Error("At least one session backend is required");
    if (new Set(backends.map((backend) => backend.id)).size !== backends.length) throw new Error("Duplicate session backend");
    this.backends = [...backends];
  }

  /** The backend with this id; throws when Moshi does not run one. */
  get(id: SessionBackendId): SessionBackend {
    const backend = this.backends.find((candidate) => candidate.id === id);
    if (!backend) throw new Error(`Session backend ${id} is not available`);
    return backend;
  }

  /**
   * The backend that keeps new sessions on `host`, and answers host-level questions (which
   * sessions exist, is the host reachable): by the host's session keeper setting
   * (`hostSessionKeeper`), tmux when Moshi runs without a daemon.
   */
  forHost(host: HostRecord): SessionBackend {
    if (hostSessionKeeper(host, this.localUser) === "daemon" && this.has("moshi")) return this.get("moshi");
    return this.get("tmux");
  }

  has(id: SessionBackendId): boolean {
    return this.backends.some((backend) => backend.id === id);
  }

  /**
   * The sessions every backend keeps on `host`, the host keeper's first, each marked with its
   * backend. A backend that cannot be reached is left out while another answers (this Mac without
   * remote login still lists its daemon sessions); when none answers, the keeper's error is thrown.
   */
  async listAllSessions(host: HostRecord, signal?: AbortSignal): Promise<BackendSessionInfo[]> {
    const keeper = this.forHost(host);
    const serving = [keeper, ...this.backends.filter((backend) => backend !== keeper && backend.serves(host))];
    const results = await Promise.allSettled(serving.map((backend) =>
      this.poll(backend, keeper, signal, (cancel) => cancel ? backend.listSessions(host, cancel) : backend.listSessions(host))));
    signal?.throwIfAborted();
    if (results.every((result) => result.status === "rejected")) throw (results[0] as PromiseRejectedResult).reason;
    const lookup = batchPaneLookup(host.id);
    return results.flatMap((result, index) => result.status === "fulfilled"
      ? result.value.map((session) => {
        const backend = serving[index];
        const pane = lookup(backend)?.(listedSessionTarget(session));
        const cwd = !session.cwd && pane && (!session.terminalId || pane.paneId === session.terminalId)
          ? terminalDirectory(pane.currentPath) : undefined;
        const currentCommand = session.currentCommand ?? pane?.currentCommand;
        const agentType = session.agentType ?? agentOfProcess(currentCommand) ?? pane?.agent;
        return { ...session, backend: backend.id,
          ...(cwd ? { cwd } : {}),
          ...(currentCommand ? { currentCommand } : {}), ...(agentType ? { agentType } : {}),
        };
      })
      : []);
  }

  /**
   * Creates (or reopens) the session `input.name` with the host's keeper, and says which backend
   * keeps it. A name another backend already uses on the host is refused: two sessions of one name
   * would be told apart only by their backend everywhere the name is shown.
   */
  createSession(host: HostRecord, input: CreateBackendSessionInput): Promise<BackendSessionInfo> {
    return startInWorktree(host, input.cwd, () => this.createWith(host, input));
  }

  private async createWith(host: HostRecord, input: CreateBackendSessionInput): Promise<BackendSessionInfo> {
    const keeper = this.forHost(host);
    const others = this.backends.filter((backend) => backend !== keeper && backend.serves(host));
    const listed = await Promise.allSettled(others.map((backend) => backend.listSessions(host)));
    const clash = listed.findIndex((result) => result.status === "fulfilled" && result.value.some((session) => session.name === input.name));
    if (clash >= 0) {
      const kind = others[clash].id === "tmux" ? " tmux 会话" : "后台进程会话";
      throw new SessionNameTakenError(input.name, `这台主机上已有名为“${input.name}”的${kind}，请换一个名字，或在列表里直接打开它`);
    }
    return { ...(await keeper.createSession(host, input)), backend: keeper.id };
  }

  /** The backend that keeps `session`, or undefined for a session none keeps (a plain shell). */
  forSession(session: Pick<SessionRecord, "provider">, options: { includeCcmux?: boolean } = {}): SessionBackend | undefined {
    const id = sessionBackendId(session, options);
    return id === undefined ? undefined : this.get(id);
  }

  /**
   * The backend that owns a terminal id. An id no backend owns goes to the first one, which
   * rejects it with its own error (tmux: "Invalid tmux pane id"), as before there was a choice.
   */
  forTerminal(terminalId: string): SessionBackend {
    return this.backends.find((backend) => backend.isTerminalId(terminalId)) ?? this.backends[0];
  }

  // ------------------------------------------------------------- host sync and the snapshot

  private async poll<T>(backend: SessionBackend, keeper: SessionBackend, signal: AbortSignal | undefined,
    read: (signal?: AbortSignal) => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    if (backend === keeper || backend.id !== "tmux") return read(signal);
    const budget = new AbortController();
    const cancel = signal ? AbortSignal.any([budget.signal, signal]) : budget.signal;
    const timer = setTimeout(() => budget.abort(), 1_500);
    try {
      return await waitWithSignal(read(cancel), cancel);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The daemon pane listing itself proves availability. Do not issue a second census. */
  async syncHost(host: HostRecord, signal: AbortSignal): Promise<void> {
    const keeper = this.forHost(host);
    let combinedTmux = false;
    if (keeper.id === "tmux" && typeof (keeper as Partial<TmuxProbeBackend>).listSessionsAndPanes === "function") {
      await (keeper as TmuxProbeBackend).listSessionsAndPanes(host, signal);
      combinedTmux = true;
    } else if (keeper.id === "tmux") {
      await keeper.listSessions(host, signal);
    }
    await this.refreshPanes(host, signal, keeper.id === "moshi", combinedTmux ? new Set([keeper]) : undefined);
  }

  async refreshPanes(host: HostRecord, signal?: AbortSignal, requireDaemon = false, skip?: ReadonlySet<SessionBackend>): Promise<void> {
    const keeper = this.forHost(host);
    await Promise.all(this.backends.filter((backend) => backend.serves(host) && !skip?.has(backend)).map(async (backend) => {
      try {
        await this.poll(backend, keeper, signal, (cancel) => backend.panes(host, cancel));
      } catch (error) {
        signal?.throwIfAborted();
        if (requireDaemon && backend === keeper) throw error;
        backend.forgetPanes(host.id);
      }
    }));
  }

  /** Overlays the hook state last read on the host onto the sessions the backends keep. */
  noteHookStatus(status: HostHookStatus, at = Date.now()): void {
    const panes = this.backends.flatMap((backend) => backend.cachedPanes(status.hostId) ?? []);
    this.hookStatuses.set(status.hostId, { status, at, sequences: new Map(panes.map((pane) => [pane.paneId, pane.seq])) });
  }

  decorate(hostId: string, sessions: SessionRecord[]): SessionRecord[] {
    const lookup = batchPaneLookup(hostId);
    const known = this.hookStatuses.get(hostId);
    return sessions.map((session) => {
      const backend = this.forSession(session);
      const resolve = backend && lookup(backend);
      if (!resolve) return withoutGuessedTurnState(session);
      const pane = resolve(sessionTarget(session));
      const agent = pane?.programStatus?.app ?? agentOfProcess(pane?.currentCommand) ?? pane?.agent ?? session.agentType;
      if (!pane || !known || (agent !== "claude" && agent !== "codex" && agent !== "antigravity")) return applyTerminalState(session, pane);
      const hook = known.status[agent];
      if (!hook) return applyTerminalState(session, pane);
      const sequence = known.sequences.get(pane.paneId);
      if (sequence === undefined) known.sequences.set(pane.paneId, pane.seq);
      // A hook proves its channel works, even if it arrived within the same epoch second as a
      // failed installation check. Synthetic supervisor marks do not prove hook availability.
      const newHook = sequence !== undefined && sequence !== pane.seq && /^(SessionStart|SessionEnd|UserPromptSubmit|PreInvocation|PostInvocation|PreToolUse|PostToolUse|PostToolUseFailure|PermissionRequest|SubagentStart|SubagentStop|Stop|Interrupt)$/u.test(pane.event ?? "");
      if (newHook || (pane.observedAtMs === undefined && (pane.updatedAt ?? 0) * 1000 > known.at)) return applyTerminalState(session, pane);
      const usable = known.status.scriptCurrent && hook.available && hook.enabled !== false && hook.installedEvents.length > 0
        && !hook.trustFailure && !(pane.event ? hook.untrustedEvents.includes(pane.event) || hook.disabledEvents?.includes(pane.event) : hook.untrustedEvents.length || hook.disabledEvents?.length);
      return applyTerminalState(session, { ...pane, hooksUsable: Boolean(usable) });
    });
  }

  /**
   * Where each session the backends keep on the host is now, by session id: the directory of its
   * terminal in the listing host sync reads every few seconds (tmux: one `list-panes -a` for the
   * whole host, `pane_current_path`; the daemon: its terminal's directory). Unlike `decorate`, a
   * terminal without hook state counts too. Nothing is asked of the host here and nothing is written
   * into the records. Left out: sessions no backend keeps (plain shells), and a backend's sessions
   * while its terminals on the host are not listed (never synced, or the last read failed).
   */
  sessionDirectories(hostId: string, sessions: readonly SessionRecord[]): SessionDirectories {
    const directories: SessionDirectories = {};
    const lookup = batchPaneLookup(hostId);
    for (const session of sessions) {
      if (session.hostId !== hostId) continue;
      const backend = this.forSession(session);
      if (!backend) continue;
      const directory = terminalDirectory(lookup(backend)?.(sessionTarget(session))?.currentPath);
      if (directory) directories[session.id] = directory;
    }
    return directories;
  }

  // ------------------------------------------------------------- AgentTerminal over all backends

  /**
   * Every backend's terminals on the host. A backend that fails fails the whole read, as before,
   * unless it never had a terminal on this host: this Mac with remote login off cannot list tmux
   * panes over ssh, and that must not hide its daemon terminals from the Bot.
   */
  async panesForBackend(host: HostRecord, id: SessionBackendId): Promise<PaneHookState[]> {
    const backend = this.get(id);
    return backend.serves(host) ? backend.panes(host) : [];
  }

  async panes(host: HostRecord): Promise<PaneHookState[]> {
    const serving = this.backends.filter((backend) => backend.serves(host));
    if (serving.length <= 1) return serving[0]?.panes(host) ?? [];
    const results = await Promise.allSettled(serving.map((backend) => backend.panes(host)));
    const failed = results.flatMap((result, index) => result.status === "rejected"
      ? [{ reason: result.reason as unknown, hadTerminals: (serving[index].cachedPanes(host.id)?.length ?? 0) > 0 }]
      : []);
    const counted = failed.find((failure) => failure.hadTerminals) ?? (failed.length === results.length ? failed[0] : undefined);
    if (counted) throw counted.reason;
    return results.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
  }

  /**
   * With `backend` (the session's own, by its provider), only that backend's terminals: a tmux
   * session "work" must never stand for the daemon session "work" on the same host, or the other way
   * round. Without it (a target whose session is unknown), the backends in order, as before.
   */
  resolveTarget(panes: readonly PaneHookState[], target: string, backend?: SessionBackendId): PaneHookState | undefined {
    if (backend !== undefined) {
      if (!this.has(backend)) return undefined;
      const own = this.get(backend);
      return own.resolveTarget(panes.filter((pane) => own.isTerminalId(pane.paneId)), target, backend);
    }
    for (const backend of this.backends) {
      const found = backend.resolveTarget(panes.filter((pane) => backend.isTerminalId(pane.paneId)), target);
      if (found) return found;
    }
    return undefined;
  }

  isTerminalId(value: string): boolean {
    return this.backends.some((backend) => backend.isTerminalId(value));
  }

  stateKey(paneId: string): string {
    return this.forTerminal(paneId).stateKey(paneId);
  }

  capture(host: HostRecord, paneId: string, options?: { escapes?: boolean; lines?: number }): Promise<string> {
    return this.forTerminal(paneId).capture(host, paneId, options);
  }

  sendText(host: HostRecord, paneId: string, text: string, expectSeq: number, options?: { mark?: boolean; identity?: DaemonTerminalIdentity }): Promise<SendResult> {
    return this.forTerminal(paneId).sendText(host, paneId, text, expectSeq, options);
  }

  startAgent(host: HostRecord, paneId: string, agent: "codex" | "claude", model?: string): Promise<StartAgentResult> {
    return this.forTerminal(paneId).startAgent(host, paneId, agent, model);
  }

  pasteText(host: HostRecord, paneId: string, text: string): Promise<PasteResult> {
    const backend = this.forTerminal(paneId);
    if (!backend.pasteText) throw new Error("填入会话不可用");
    return backend.pasteText(host, paneId, text);
  }

  sendApprovalKey(host: HostRecord, paneId: string, key: string, permissionSeq: string, workingSeq?: number, identity?: DaemonTerminalIdentity): Promise<"sent" | "stale" | "copy_mode"> {
    return this.forTerminal(paneId).sendApprovalKey(host, paneId, key, permissionSeq, workingSeq, ...(identity ? [identity] as const : []));
  }

  sendChoiceKeys(host: HostRecord, paneId: string, keys: readonly ChoiceKey[], state: ChoicePaneState, seq: number, identity?: DaemonTerminalIdentity): Promise<"sent" | "stale" | "copy_mode"> {
    return this.forTerminal(paneId).sendChoiceKeys(host, paneId, keys, state, seq, ...(identity ? [identity] as const : []));
  }

  readPayload(host: HostRecord, paneId: string, kind: "stop" | "permission"): Promise<Record<string, unknown> | undefined> {
    return this.forTerminal(paneId).readPayload(host, paneId, kind);
  }

  markIdle(host: HostRecord, paneId: string, event: string, expectSeq: number): Promise<boolean> {
    return this.forTerminal(paneId).markIdle(host, paneId, event, expectSeq);
  }

  markState(host: HostRecord, paneId: string, state: "idle" | "working", event: string, expectSeq: number): Promise<boolean> {
    return this.forTerminal(paneId).markState(host, paneId, state, event, expectSeq);
  }

  setBorder(host: HostRecord, paneId: string, label: string): Promise<BorderBackup> {
    return this.forTerminal(paneId).setBorder(host, paneId, label);
  }

  restoreBorder(host: HostRecord, paneId: string, backup: BorderBackup, options?: { keepWindow?: boolean }): Promise<void> {
    return this.forTerminal(paneId).restoreBorder(host, paneId, backup, options);
  }
}

/** A terminal's directory as tmux or the daemon reported it, when it is a plain absolute path. */
function terminalDirectory(path: string | undefined): string | undefined {
  return path?.startsWith("/") && path.length <= 4_096 && !/[\x00-\x1f\x7f]/u.test(path) ? path : undefined;
}
