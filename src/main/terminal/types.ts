import type {
  HostRecord,
  OpenTerminalInput,
  PreferredTransport,
  SessionRecord,
  TerminalChunk,
  TerminalExitReason,
} from "../../shared/contracts";

/** The host and ccmux session resolved from an IPC-safe OpenTerminalInput. */
export interface ResolvedTerminalTarget {
  host: Pick<
    HostRecord,
    | "id"
    | "address"
    | "sshPort"
    | "username"
    | "authKind"
    | "authRef"
    | "privateKeyPath"
    | "preferredTransport"
  >;
  session: Pick<SessionRecord, "id" | "provider" | "remoteSessionId" | "tmuxPane" | "cwd">;
}

export type TerminalTargetResolver = (
  input: OpenTerminalInput,
) => ResolvedTerminalTarget | Promise<ResolvedTerminalTarget>;

/** How a terminal connection runs: an ssh or mosh client, or attached to a Moshi daemon terminal. */
export type TerminalTransport = PreferredTransport | "daemon";

export interface TerminalCommand {
  executable: "mosh" | "ssh";
  args: string[];
  transport: PreferredTransport;
  tmuxTarget?: string;
}

export interface TerminalOpenResult {
  connectionId: string;
  transport: TerminalTransport;
  /** Attached to tmux, its client noted under `tmuxClientOption(connectionId)`. */
  tmuxClient?: boolean;
}

export interface TerminalExitEvent extends PtyExitEvent {
  connectionId: string;
  transport: TerminalTransport;
}

export interface TerminalManagerOptions {
  resolveTarget: TerminalTargetResolver;
  resolveEnvironment?: (
    target: ResolvedTerminalTarget,
  ) => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>;
  spawn?: PtySpawn;
  /** Puts Moshi's shell integration on the host; true when a shell may start with it. */
  prepareShellIntegration?: (target: ResolvedTerminalTarget) => Promise<boolean>;
  createConnectionId?: () => string;
  /**
   * Have each tmux client note its name, for window sizing. Only for terminals that take part in it:
   * the note is cleared when the window's sizing lets the connection go.
   */
  noteTmuxClients?: boolean;
  /**
   * Opens a Moshi daemon session's terminal (provider "moshi") at the viewer's size; without it
   * such sessions cannot be opened. Daemon terminals run on this Mac, never over ssh.
   */
  openDaemon?: (target: ResolvedTerminalTarget, columns: number, rows: number) => Promise<PtyLike>;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface PtyExitEvent {
  exitStatusUnknown?: boolean;
  exitCode: number;
  signal?: number;
  reason?: TerminalExitReason;
}

export interface DisposableLike {
  dispose(): void;
}

export type PtySnapshotMetadata = {
  reset: true;
  snapshotSize: NonNullable<TerminalChunk["snapshotSize"]>;
  synchronizedOutputMode: boolean;
  scrollbackTruncated?: boolean;
};

export interface PtyLike {
  /** A string is written UTF-8 encoded; a Buffer byte for byte. */
  write(data: string | Buffer): void;
  resize(columns: number, rows: number): void;
  kill(signal?: string): void;
  /** Stop and restart reading output, so a renderer that cannot keep up holds the program back. */
  pause?(): void;
  resume?(): void;
  /** Snapshot data replaces the screen and is serialized on the grid in its metadata. */
  onData(listener: (data: string, snapshot?: PtySnapshotMetadata) => void): DisposableLike;
  onExit(listener: (event: PtyExitEvent) => void): DisposableLike;
  /** A daemon terminal's view: its name for size claims (the connection id). */
  setViewKey?(key: string): void;
}

export interface PtySpawnOptions {
  name: string;
  cols: number;
  rows: number;
  cwd: string;
  env: Record<string, string>;
}

export type PtySpawn = (
  executable: string,
  args: string[],
  options: PtySpawnOptions,
) => PtyLike;

export interface TerminalOpenOptions {
  transport?: PreferredTransport;
}
