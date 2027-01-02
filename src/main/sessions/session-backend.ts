import type { TerminalPin } from "../daemon/terminal-pin";
import type { CreateTmuxInput, HostRecord, SessionRecord, TmuxSessionInfo } from "../../shared/contracts";
import type { PaneHookState } from "../../shared/hook-contracts";
import type { AgentTerminal, PasteResult, TypeCommandResult } from "../executions/AgentTerminal";
import type { NotedLaunch } from "../../daemon/protocol/daemon-protocol";

/**
 * How a session's terminal is kept alive between attaches: tmux, or the Moshi daemon ("moshi").
 */
export type SessionBackendId = "tmux" | "moshi";

/** A kept session on a host as a backend lists it (for tmux, one `tmux list-sessions` row). */
export const CREATED_TERMINAL = Symbol("created daemon terminal");
export type BackendSessionInfo = TmuxSessionInfo & { [CREATED_TERMINAL]?: TerminalPin };
export type CreateBackendSessionInput = CreateTmuxInput & {
  /** Main-only launch environment, supplied at session creation so terminal echo cannot reveal it. */
  launchEnv?: Record<string, string>;
  /**
   * Refuse a name already taken (SessionNameTakenError) instead of returning that session: for a
   * caller that goes on to type into the session it made. Not part of the tmux:create request.
   */
  exclusive?: boolean;
};

/** A session of this name is already on the host (exclusive creation, or another backend's). */
export class SessionNameTakenError extends Error {
  constructor(readonly sessionName: string, message = `这台主机上已有名为“${sessionName}”的会话`) {
    super(message);
    this.name = "SessionNameTakenError";
  }
}

/**
 * Everything Moshi does to sessions kept by one backend. Code above this layer (Bot supervisor,
 * phone, MCP, voice, history copy, splits, IPC) reaches tmux only through it.
 *
 * Two kinds of names appear:
 * - a session `target` (`sessionTarget(record)`): for tmux a session name or a pane id;
 * - a terminal id (`PaneHookState.paneId`): one terminal inside a session, `%7` for tmux.
 *   `isTerminalId` says which ids belong to this backend.
 */
export interface SessionBackend extends AgentTerminal {
  readonly id: SessionBackendId;
  /** Whether this backend keeps sessions on `host` at all (the daemon: only on this Mac). */
  serves(host: HostRecord): boolean;

  // --- session discovery and lifecycle ------------------------------------------------------
  /** The sessions kept on the host. Also serves as the host's reachability probe in host sync. */
  listSessions(host: HostRecord, signal?: AbortSignal): Promise<BackendSessionInfo[]>;
  /** Creates the session `input.name` (or returns the one already there) and lists it. */
  createSession(host: HostRecord, input: CreateBackendSessionInput): Promise<BackendSessionInfo>;
  /** Ends the session with exactly this name, and everything running in it. */
  killSession(host: HostRecord, name: string, expected?: TerminalPin): Promise<void>;
  /** The name of the session a target (a session name or a terminal id) belongs to. */
  sessionName(host: HostRecord, target: string): Promise<string>;

  /** Restarts only this host's Moshi daemon; never a tmux server. */
  restartDaemon?(host: HostRecord): Promise<void>;

  // --- terminal state, cached per host for snapshot decoration ------------------------------
  panes(host: HostRecord, signal?: AbortSignal): Promise<PaneHookState[]>;
  /** Fresh hook state for a guarded write, without a host-wide process census. */
  inputPane?(host: HostRecord, target: string): Promise<PaneHookState | undefined>;
  /** The terminals `panes(host)` read last for this host, if any. */
  cachedPanes(hostId: string): PaneHookState[] | undefined;
  /** Drops the cached terminals of a host (unreachable, or without hook state). */
  forgetPanes(hostId: string): void;

  // --- attaching for display ----------------------------------------------------------------
  /**
   * The remote shell command that attaches a terminal client to `target`. With `clientKey`, the
   * attached client notes its name so `setClientSize` can find it later.
   */
  attachCommand(target: string, clientKey?: string): string;
  /** Whether one of Moshi's attached clients sets its session's size (`claim`) or yields to others. */
  setClientSize(host: HostRecord, clientKey: string, claim: boolean): Promise<boolean>;
  /** Forgets the client a closed connection of Moshi's noted. */
  forgetClient(host: HostRecord, clientKey: string): Promise<void>;
  /** True while a view has queued, unacknowledged or interrupted input for this pane. */
  hasPendingInput?(host: HostRecord, paneId: string): boolean;

  // --- reading screen and history -----------------------------------------------------------
  /**
   * A string is the saved normal screen behind an active alternate screen, including an empty screen.
   * `undefined` means inline mode. `null` means the alternate-screen baseline is unavailable.
   */
  captureNormalScreen?(host: HostRecord, paneId: string, options?: { lines?: number }): Promise<string | null | undefined>;
  /** Up to 20000 lines of history and screen, for the history dialog. */
  captureHistory(host: HostRecord, target: string): Promise<string>;
  /** The last 200 lines (at most 16000 characters), for voice discussions. */
  captureContext(host: HostRecord, target: string): Promise<string>;
  /** The last `lines` (1..2000) lines of history and screen, for MCP lookups. */
  captureRecent(host: HostRecord, target: string, lines: number): Promise<string>;

  /** Pastes text into the Agent's input without pressing Enter; every backend supports it. */
  pasteText(host: HostRecord, paneId: string, text: string): Promise<PasteResult>;
  /**
   * Types one command line into a terminal that sits at a shell and presses Enter (a new session's
   * first command: starting its Agent). Checked right before: a terminal running anything else
   * gets nothing ("busy"). Nothing is cancelled first, so a shell still starting up is not cut short.
   * `launch`: the command starts Claude Code or Codex with these flags and this launch's id in its
   * environment; a keeper that can resume the Agent after a crash (the Moshi daemon) keeps them for
   * the resume of that Agent only.
   */
  typeCommand?(host: HostRecord, paneId: string, command: string, launch?: NotedLaunch, expected?: TerminalPin): Promise<TypeCommandResult>;
  /** Sends EOF directly to a pane only if the expected command still owns its foreground. */
  sendEof?(host: HostRecord, paneId: string, expectedCommand: string): Promise<TypeCommandResult>;
  /** Sends Ctrl+C directly to the pane. Leaving copy mode consumes the key. */
  sendCancel?(host: HostRecord, paneId: string): Promise<"sent" | "copy_mode">;
  /**
   * Optional shell-readiness probe for newly created terminals (e.g. daemon OSC 133;A prompt mark).
   * Prevents typing while shell startup files (such as Powerlevel10k instant prompt) are still running.
   */
  shellPromptReady?(host: HostRecord, paneId: string): Promise<"ready" | "waiting" | "unsupported">;
  /** Defaults to the local daemon. A fresh read must start after the launch, even if a probe is already running. */
  getForegroundCommand?(terminalId: string, options?: { fresh?: boolean; host?: HostRecord }): Promise<string | undefined>;

  // --- terminal facts -----------------------------------------------------------------------
  /** Whether the mouse wheel must be sent as PageUp/PageDown (Codex's full-screen transcript). */
  needsPageWheel(host: HostRecord, target: string): Promise<boolean>;
  /** The terminal's working directory and the Git project root containing it (or the directory). */
  currentProjectPath(host: HostRecord, target: string): Promise<{ cwd: string; projectPath: string }>;
}

/**
 * Which backend keeps a session, from its record alone; undefined for a session no backend keeps
 * (a plain shell). ccmux sessions live in tmux panes: callers that only need that pane (attach,
 * screen reads, paste) pass `includeCcmux`; Agent supervision and hook state stay with sessions
 * whose provider is the backend itself, as before.
 *
 * This is the one place a session's provider maps to a backend.
 */
export function sessionBackendId(
  session: Pick<SessionRecord, "provider">,
  options: { includeCcmux?: boolean } = {},
): SessionBackendId | undefined {
  switch (session.provider) {
    case "tmux":
      return "tmux";
    case "moshi":
      return "moshi";
    case "ccmux":
      return options.includeCcmux ? "tmux" : undefined;
    default:
      return undefined;
  }
}

/** The target that names a session to its backend: its terminal id when kept, else its remote id. */
export function sessionTarget(session: Pick<SessionRecord, "tmuxPane" | "remoteSessionId">): string {
  return session.tmuxPane || session.remoteSessionId;
}
