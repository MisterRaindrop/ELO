import { TerminalOpenCancelledError, TerminalSessionEndedError } from "./TerminalSessionEndedError";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { spawn as nodePtySpawn } from "node-pty";
import type { HostRecord, OpenTerminalInput, TerminalChunk } from "../../shared/contracts";
import type { ResourceHandle, UplinkLease } from "../../shared/uplink/contracts";
import { type HostBindingRegistry, mainHostBindings } from "../hosts/host-binding";
import { reserveTerminalConnection } from "../hosts/uplink-orchestrator";
import { buildTerminalCommand } from "./command";
import { assertWorktreeFree } from "../worktrees/worktree-guard";
import { daemonSnapshotChunk, screenAttachmentObserver, type AuthorityScreen, type ScreenAttachment } from "./terminal-screen-source";
import type {
  DisposableLike,
  PtyExitEvent,
  PtyLike,
  PtySpawn,
  TerminalExitEvent,
  TerminalManagerOptions,
  TerminalOpenOptions,
  TerminalOpenResult,
  TerminalTransport,
} from "./types";

interface ActiveTerminal {
  handle?: Readonly<ResourceHandle>;
  releaseConnection?: () => void;
  hostId: string;
  sessionId: string;
  pty: PtyLike;
  transport: TerminalTransport;
  disposables: DisposableLike[];
  closed: boolean;
  ready: boolean;
  pauseReasons: Set<"output" | "restore">;
  pendingData: string[];
  pendingSnapshot?: TerminalChunk;
  authority?: AuthorityScreen;
  pendingCharacters: number;
  pendingTruncated: boolean;
  initialPaused: boolean;
  receivedData: boolean;
  redrawAttempts: number;
  redrawTimer?: ReturnType<typeof setTimeout>;
}

interface OpeningTerminal {
  hostId: string;
  sessionId: string;
  cancelled?: Error;
  waiting?: AbortController;
}

type RoutedTerminalOptions = TerminalManagerOptions & {
  uplinkRouteResolver?: (host: HostRecord) => Promise<UplinkLease | undefined>;
  bindingRegistry?: HostBindingRegistry;
};

type DataListener = (chunk: TerminalChunk) => void;
type ExitListener = (event: TerminalExitEvent) => void;

const DEFAULT_COLUMNS = 80;
const DEFAULT_ROWS = 24;
const INITIAL_REDRAW_DELAY_MS = 2_500;
const MAX_INITIAL_REDRAW_ATTEMPTS = 12;
const MAX_PENDING_CHARACTERS = 256 * 1024;
const PENDING_TRUNCATED_NOTICE = "\r\nMoshi: 启动输出过多，已截取最后一段。\r\n";

function validatedDimension(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

function processEnvironment(
  overrides: Readonly<Record<string, string | undefined>> = {},
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) result[key] = value;
  }
  // Interactive terminals must not inherit non-interactive color suppression
  // from an agent shell that launched Moshi; explicit overrides still apply.
  delete result.NO_COLOR;
  delete result.CLICOLOR;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete result[key];
    else result[key] = value;
  }
  result.TERM = "xterm-256color";
  result.COLORTERM = "truecolor";
  return result;
}

function isLocalPtyFailure(error: unknown): boolean {
  return error instanceof Error && /posix_spawnp failed|out of pty devices|Device not configured/iu.test(error.message);
}

const defaultSpawn: PtySpawn = (executable, args, options) =>
  nodePtySpawn(executable, args, options) as PtyLike;

export class TerminalManager {
  private readonly uplinkRouteResolver?: RoutedTerminalOptions["uplinkRouteResolver"];
  private readonly bindings: HostBindingRegistry;
  private readonly resolveTarget: TerminalManagerOptions["resolveTarget"];
  private readonly resolveEnvironment?: TerminalManagerOptions["resolveEnvironment"];
  private readonly prepareShellIntegration?: TerminalManagerOptions["prepareShellIntegration"];
  private readonly spawn: PtySpawn;
  private readonly createConnectionId: () => string;
  private readonly noteTmuxClients: boolean;
  private readonly openDaemon?: TerminalManagerOptions["openDaemon"];
  private readonly env: Record<string, string>;
  private readonly active = new Map<string, ActiveTerminal>();
  private readonly dataListeners = new Set<DataListener>();
  private readonly exitListeners = new Set<ExitListener>();
  /** Opens still waiting on the target or credentials; closing their session or host cancels them. */
  private readonly opening = new Set<OpeningTerminal>();

  constructor(options: RoutedTerminalOptions) {
    this.uplinkRouteResolver = options.uplinkRouteResolver;
    this.bindings = options.bindingRegistry ?? mainHostBindings;
    this.resolveTarget = options.resolveTarget;
    this.resolveEnvironment = options.resolveEnvironment;
    this.prepareShellIntegration = options.prepareShellIntegration;
    this.spawn = options.spawn ?? defaultSpawn;
    this.createConnectionId = options.createConnectionId ?? randomUUID;
    this.noteTmuxClients = options.noteTmuxClients ?? false;
    this.openDaemon = options.openDaemon;
    this.env = processEnvironment(options.env);
  }

  async open(
    input: OpenTerminalInput,
    options: TerminalOpenOptions = {},
  ): Promise<TerminalOpenResult & { moshDowngraded?: true }> {
    const opening: OpeningTerminal = { hostId: input.hostId, sessionId: input.sessionId };
    this.opening.add(opening);
    let releaseConnection: (() => void) | undefined;
    try {
      const target = await this.resolveTarget(input);
      if (opening.cancelled) throw opening.cancelled;
      if (target.session.provider === "moshi") return await this.openDaemonTerminal(input, target, opening);
      // A plain shell starts anew with each view; the other sessions are only attached to.
      if (target.session.provider === "shell") assertWorktreeFree(target.host as HostRecord, target.session.cwd);
      this.bindings.observeTarget(target.host);
      const before = this.bindings.createHandle(target.host.id, randomUUID());
      // Main resolves the full host record. Legacy target resolvers only need the SSH fields.
      let uplinkLease = this.uplinkRouteResolver ? await this.uplinkRouteResolver(target.host as HostRecord) : undefined;
      if (opening.cancelled) throw opening.cancelled;
      const handle = uplinkLease
        ? this.bindings.createHandle(target.host.id, before.resourceId, uplinkLease.leaseId)
        : before;
      // First resolution can load the persisted binding into a previously empty registry.
      if (!this.bindings.isHandleCurrent(handle)) throw new TerminalOpenCancelledError();
      if (uplinkLease && handle.bindingRevision > 0 &&
          (handle.bindingRevision !== uplinkLease.bindingRevision || handle.bindingId !== uplinkLease.bindingId)) {
        throw new TerminalOpenCancelledError();
      }
      if (uplinkLease?.route === "uplink" && uplinkLease.localHostId !== target.host.id) throw new TerminalOpenCancelledError();
      const credentialEnvironment = (await this.resolveEnvironment?.(target)) ?? {};
      const shellIntegration = target.session.provider === "shell"
        && (await this.prepareShellIntegration?.(target).catch(() => false)) === true;
      if (uplinkLease?.route === "uplink" && !opening.cancelled) {
        opening.waiting = new AbortController();
        const reservation = await reserveTerminalConnection(uplinkLease, opening.waiting.signal);
        releaseConnection = reservation.release;
        uplinkLease = reservation.lease;
      }
      if (opening.cancelled || !this.bindings.isHandleCurrent(handle)) throw new TerminalOpenCancelledError();
      const preferredTransport = options.transport ?? target.host.preferredTransport;
      const columns = validatedDimension(input.columns, DEFAULT_COLUMNS);
      const rows = validatedDimension(input.rows, DEFAULT_ROWS);
      const connectionId = this.createConnectionId();
      const commandOptions = { shellIntegration, uplinkLease, ...(this.noteTmuxClients ? { tmuxClientKey: connectionId } : {}) };
      let command = buildTerminalCommand(target, preferredTransport, commandOptions);
      const spawnOptions = {
        name: "xterm-256color",
        cols: columns,
        rows,
        cwd: homedir(),
        env: { ...this.env, ...credentialEnvironment, ...command.envOverrides },
      };

      let pty: PtyLike;

      try {
        pty = this.spawn(command.executable, command.args, spawnOptions);
      } catch (error) {
        // node-pty can leave an opened PTY master behind when its native spawn
        // fails. Switching from Mosh to SSH cannot repair a local PTY failure.
        if (command.transport !== "mosh" || isLocalPtyFailure(error)) throw error;
        command = buildTerminalCommand(target, "ssh", commandOptions);
        pty = this.spawn(command.executable, command.args, spawnOptions);
      }

      const active = this.track(connectionId, target.host.id, input.sessionId, pty, command.transport);
      active.releaseConnection = releaseConnection;
      releaseConnection = undefined;
      active.handle = handle;
      active.disposables.push({ dispose: this.bindings.onInvalidated((hostId) => {
        if (active.hostId === hostId && active.handle && !this.bindings.isHandleCurrent(active.handle)) {
          this.finish(connectionId, active);
        }
      }) });
      return {
        connectionId, transport: command.transport,
        ...(command.moshDowngraded && { moshDowngraded: true }),
        ...(this.noteTmuxClients && command.tmuxTarget ? { tmuxClient: true } : {}),
      };
    } catch (error) {
      throw opening.cancelled ?? error;
    } finally {
      releaseConnection?.();
      this.opening.delete(opening);
    }
  }

  /** A Moshi daemon session: attached through the daemon on this Mac, no ssh and no tmux client. */
  private async openDaemonTerminal(
    input: OpenTerminalInput,
    target: Awaited<ReturnType<TerminalManagerOptions["resolveTarget"]>>,
    opening: OpeningTerminal,
  ): Promise<TerminalOpenResult> {
    if (!this.openDaemon) throw new Error("这个版本没有启用 Moshi 后台进程");
    let snapshot: ScreenAttachment | undefined;
    const open = this.openDaemon;
    const pty = await screenAttachmentObserver.run(
      (attachment) => { snapshot = attachment; },
      () => open(target, validatedDimension(input.columns, DEFAULT_COLUMNS), validatedDimension(input.rows, DEFAULT_ROWS)),
    );
    if (opening.cancelled) {
      pty.kill();
      throw opening.cancelled;
    }
    const connectionId = this.createConnectionId();
    // Size claims for this view (window focus, TmuxClientSizing) name it by its connection id.
    pty.setViewKey?.(connectionId);
    const active = this.track(connectionId, target.host.id, input.sessionId, pty, "daemon", () => {
      const attachment = snapshot;
      snapshot = undefined;
      return attachment;
    });
    // The snapshot draws the screen at once; nudging with Ctrl-L could reach an Agent's input.
    active.redrawAttempts = MAX_INITIAL_REDRAW_ATTEMPTS;
    return { connectionId, transport: "daemon" };
  }

  private track(
    connectionId: string,
    hostId: string,
    sessionId: string,
    pty: PtyLike,
    transport: TerminalTransport,
    takeSnapshot?: () => ScreenAttachment | undefined,
  ): ActiveTerminal {
    const active: ActiveTerminal = {
      hostId,
      sessionId,
      pty,
      transport,
      disposables: [],
      closed: false,
      ready: false,
      pauseReasons: new Set(),
      pendingData: [],
      pendingCharacters: 0,
      pendingTruncated: false,
      initialPaused: false,
      receivedData: false,
      redrawAttempts: 0,
    };
    this.active.set(connectionId, active);

    active.disposables.push(
      pty.onData((data, snapshot) => {
        if (this.active.get(connectionId) !== active || active.closed) return;
        active.releaseConnection?.();
        active.releaseConnection = undefined;
        active.receivedData = true;
        if (active.redrawTimer) {
          clearTimeout(active.redrawTimer);
          active.redrawTimer = undefined;
        }
        const attachment = takeSnapshot?.();
        if (attachment) {
          active.authority = process.env.MOSHI_KEEP_MAIN_MIRROR !== "1" ? attachment.authority : undefined;
        }
        const chunk = attachment
          ? { ...daemonSnapshotChunk(connectionId, attachment.snapshot, active.authority ? attachment.screen : undefined), data }
          : { connectionId, data, ...snapshot };
        if (active.ready) {
          for (const listener of this.dataListeners) listener(chunk);
          this.requestInitialRedraw(connectionId, active);
          return;
        }
        if (chunk.reset) {
          // A new snapshot supersedes earlier output and may exceed the limit for live bytes.
          active.pendingSnapshot = chunk;
          active.pendingData.length = 0;
          active.pendingCharacters = 0;
          active.pendingTruncated = false;
          return;
        }
        active.pendingData.push(data);
        active.pendingCharacters += data.length;
        if (active.pendingCharacters >= MAX_PENDING_CHARACTERS) {
          if (!active.initialPaused && active.pty.pause) {
            active.initialPaused = true;
            active.pty.pause();
          }
          if (active.pendingCharacters > MAX_PENDING_CHARACTERS) {
            // A PTY can still deliver a few chunks after pausing; retain only
            // its final screen when the renderer has not attached yet.
            active.pendingData = [active.pendingData.join("").slice(-MAX_PENDING_CHARACTERS)];
            active.pendingCharacters = active.pendingData[0].length;
            active.pendingTruncated = true;
          }
        }
      }),
      pty.onExit((event) => this.finish(connectionId, active, event)),
    );
    return active;
  }

  ready(connectionId: string): void {
    const terminal = this.requireActive(connectionId);
    if (terminal.ready) return;
    terminal.ready = true;
    const snapshot = terminal.pendingSnapshot;
    terminal.pendingSnapshot = undefined;
    const chunks = snapshot ? [snapshot] : [];
    if (terminal.pendingData.length > 0) {
      chunks.push({ connectionId, data: `${terminal.pendingTruncated ? PENDING_TRUNCATED_NOTICE : ""}${terminal.pendingData.join("")}` });
      terminal.pendingData.length = 0;
      terminal.pendingCharacters = 0;
    }
    for (const chunk of chunks) for (const listener of this.dataListeners) listener(chunk);
    if (terminal.initialPaused) {
      terminal.initialPaused = false;
      if (terminal.pauseReasons.size === 0) terminal.pty.resume?.();
    }
    this.requestInitialRedraw(connectionId, terminal);
  }

  /**
   * `binary`: each character of `data` is one byte (0-255) for the program, as xterm hands over
   * its X10 mouse reports; written as those bytes, not UTF-8 encoded.
   */
  write(connectionId: string, data: string, options: { binary?: boolean } = {}): void {
    const terminal = this.requireActive(connectionId);
    if (options.binary) {
      terminal.pty.write(Buffer.from(data, "latin1"));
      return;
    }
    // The daemon adapter owns the whole paste so it can wait for each
    // acceptance before producing another slice or sending the submit key.
    if (terminal.transport === "daemon") {
      terminal.pty.write(data);
      return;
    }
    // A large paste goes in pieces: one huge write can stall ssh's pty and the program reading it.
    for (const chunk of writeChunks(data)) terminal.pty.write(chunk);
  }

  resize(connectionId: string, columns: number, rows: number): void {
    const terminal = this.requireActive(connectionId);
    terminal.pty.resize(
      validatedDimension(columns, DEFAULT_COLUMNS),
      validatedDimension(rows, DEFAULT_ROWS),
    );
  }

  /**
   * Flow control from the renderer: while its terminal has a large backlog to draw, stop reading
   * the PTY. The local ssh/mosh process then stops reading too, so a flood (`yes`, a huge `cat`)
   * waits at its source instead of piling up in the renderer, and Ctrl-C still reaches it at once.
   * Unknown or closed connections are ignored: the renderer may report after one has ended.
   */
  setPaused(connectionId: string, paused: boolean, reason: "output" | "restore" = "output"): void {
    const terminal = this.active.get(connectionId);
    if (!terminal || terminal.closed) return;
    const wasPaused = terminal.pauseReasons.size > 0;
    if (paused) terminal.pauseReasons.add(reason);
    else terminal.pauseReasons.delete(reason);
    const isPaused = terminal.pauseReasons.size > 0;
    if (wasPaused === isPaused || terminal.initialPaused) return;
    if (isPaused) terminal.pty.pause?.();
    else terminal.pty.resume?.();
  }

  close(connectionId: string): boolean {
    const terminal = this.active.get(connectionId);
    if (!terminal) return false;

    return this.finish(connectionId, terminal);
  }

  closeAll(): void {
    for (const opening of this.opening) {
      opening.cancelled ??= new TerminalOpenCancelledError();
      opening.waiting?.abort();
    }
    for (const connectionId of [...this.active.keys()]) this.close(connectionId);
  }

  closeHost(hostId: string): void {
    for (const opening of this.opening) if (opening.hostId === hostId) {
      opening.cancelled ??= new TerminalOpenCancelledError();
      opening.waiting?.abort();
    }
    for (const [connectionId, terminal] of this.active) {
      if (terminal.hostId === hostId) this.close(connectionId);
    }
  }

  /** Close a removed session's terminal, including one that is still opening. */
  closeSession(sessionId: string): void {
    for (const opening of this.opening) {
      if (opening.sessionId === sessionId) {
        opening.cancelled = new TerminalSessionEndedError("The connection was removed while it was opening");
        opening.waiting?.abort();
      }
    }
    for (const [connectionId, terminal] of this.active) {
      if (terminal.sessionId === sessionId) this.close(connectionId);
    }
  }

  has(connectionId: string): boolean {
    return this.active.has(connectionId);
  }

  /** How an open connection runs ("daemon" for a Moshi daemon terminal, local or remote). */
  transportOf(connectionId: string): TerminalTransport | undefined {
    return this.active.get(connectionId)?.transport;
  }

  authorityScreen(connectionId: string): AuthorityScreen | undefined {
    return this.active.get(connectionId)?.authority;
  }

  onData(listener: DataListener): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  onExit(listener: ExitListener): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  private finish(
    connectionId: string,
    terminal: ActiveTerminal,
    exit?: PtyExitEvent,
  ): boolean {
    if (this.active.get(connectionId) !== terminal || terminal.closed) return false;

    terminal.closed = true;
    this.active.delete(connectionId);
    try {
      this.disposeTerminal(terminal);
      if (!exit) terminal.pty.kill();
    } finally {
      const event: TerminalExitEvent = {
        connectionId, exitCode: exit?.exitCode ?? 0, signal: exit?.signal, transport: terminal.transport,
        ...(exit?.reason && { reason: exit.reason }),
        ...(exit?.exitStatusUnknown && { exitStatusUnknown: true }),
      };
      for (const listener of this.exitListeners) {
        try {
          listener(event);
        } catch {
          // Keep notifying listeners and closing other terminals if a subscriber fails.
        }
      }
    }
    return true;
  }

  private requireActive(connectionId: string): ActiveTerminal {
    const terminal = this.active.get(connectionId);
    if (!terminal || terminal.closed) {
      throw new Error(`Unknown terminal connection: ${connectionId}`);
    }
    return terminal;
  }

  private disposeTerminal(terminal: ActiveTerminal): void {
    terminal.releaseConnection?.();
    if (terminal.redrawTimer) clearTimeout(terminal.redrawTimer);
    for (const disposable of terminal.disposables.splice(0)) disposable.dispose();
  }

  private requestInitialRedraw(connectionId: string, terminal: ActiveTerminal): void {
    if (
      terminal.redrawTimer ||
      terminal.receivedData ||
      terminal.closed ||
      !terminal.ready ||
      terminal.redrawAttempts >= MAX_INITIAL_REDRAW_ATTEMPTS
    ) {
      return;
    }

    // node-pty returns as soon as the local mosh process starts, before its SSH
    // bootstrap necessarily reaches tmux. Until the first screen arrives, a
    // bounded Ctrl-L retry asks shells and terminal UIs to repaint. It does not
    // submit a command or change the remote session's process state.
    terminal.redrawTimer = setTimeout(() => {
      terminal.redrawTimer = undefined;
      if (
        this.active.get(connectionId) !== terminal ||
        terminal.closed ||
        terminal.receivedData
      ) {
        return;
      }
      terminal.redrawAttempts += 1;
      terminal.pty.write("\x0c");
      this.requestInitialRedraw(connectionId, terminal);
    }, INITIAL_REDRAW_DELAY_MS);
  }
}

/** Writes larger than this go to the PTY in pieces. */
export const ptyWriteChunkChars = 16 * 1024;

/** Splits on code-point boundaries so a surrogate pair is never cut in two. */
export function writeChunks(data: string, size = ptyWriteChunkChars): string[] {
  if (data.length <= size) return [data];
  const chunks: string[] = [];
  let start = 0;
  while (start < data.length) {
    let end = Math.min(start + size, data.length);
    const last = data.charCodeAt(end - 1);
    if (end < data.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    chunks.push(data.slice(start, end));
    start = end;
  }
  return chunks;
}
