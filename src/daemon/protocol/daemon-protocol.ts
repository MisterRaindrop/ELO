// The Moshi daemon's wire protocol. Shape follows Orca's daemon (src/main/daemon/protocol:
// daemon-rpc-contract.ts, daemon-hello-protocol.ts, daemon-stream-events.ts): each client opens
// two connections to one socket, a control connection carrying NDJSON requests and replies and a
// stream connection carrying events; both start with a hello that must carry the exact protocol
// version and the token from the 0600 token file. The request set is Moshi's own.
import type { TerminalChunk, TerminalHistoryPageRequest, TerminalHistoryPageResponse, TerminalShellEvent } from '../../shared/contracts'
import type { TerminalModes } from './terminal-modes'
import type { DaemonTerminalIdentity, DaemonTerminalState } from '../../shared/hook-contracts'
import type { TerminalSnapshot } from './terminal-snapshot'
import type { AgentLaunchRecipe, AgentSessionFacts } from '../agent/agent-resume'
import type { ProgramStatusSnapshot } from '../../shared/program-status/state'
import type { NestedAgentProcess, SessionSubagent } from '../../shared/subagent-roster'

export type { AgentLaunchRecipe, AgentSessionFacts, NotedLaunch, ResumableAgent } from '../agent/agent-resume'

/**
 * Raised on any incompatible change; client and daemon must match exactly. A newer Moshi keeps
 * using a running daemon of an older build with the same protocol (daemon-manager.ts): a request
 * or field that build's daemon cannot handle needs a new protocol version, or a capability the
 * client checks before using it.
 */
export const PROTOCOL_VERSION = 1

/** Requests whose id starts with this get no reply (writes, resizes). */
export const NOTIFY_PREFIX = 'notify_'

export type HelloMessage = {
  type: 'hello'
  version: number
  token: string
  clientId: string
  role: 'control' | 'stream' | 'mcp'
  capabilities?: string[]
  connectionGeneration?: string
}

export type DaemonIdentity = {
  pid: number
  startedAtMs: number
  launchNonce: string
  /** The build that runs the daemon (Moshi's app version); part of the socket name. */
  daemonVersion: string
  protocolVersion: number
  /**
   * What this daemon does beyond its protocol version, so a client can tell an older daemon of
   * the same protocol apart (absent there). See DAEMON_CAPABILITIES.
   */
  capabilities?: string[]
}

export const BINARY_STREAM_CAPABILITY = 'stream.binary.v2'
export const AUTHORITATIVE_SCREEN_CAPABILITY = 'terminal.authoritative-screen.v1'

/** `write` with `binary: true` writes each character of `data` as one byte, not UTF-8 encoded. */
export const BINARY_WRITE_CAPABILITY = 'binary-write'
export const GUARDED_FOREGROUND_COMMAND_CAPABILITY = 'guarded-write.foreground-command.v1'
/**
 * `restoreOrphans` restores only terminals whose daemon is proven gone (history-owner.ts). Older
 * daemons took a running daemon of another build for dead and restored its terminals a second
 * time; a client asks only a daemon with this capability to adopt orphans.
 */
export const OWNER_PROOF_CAPABILITY = 'history.owner-proof.v1'
export const TERMINAL_IDENTITY_CAPABILITY = 'terminal.identity.v1'
/** Advertised by Unix Rust terminal hosts only. */
export const HANDOVER_CAPABILITY = 'terminal.handover.v1'
export const INPUT_RECEIPT_CAPABILITY = 'terminal.input-receipt.v1'
export const MCP_REVERSE_CAPABILITY = 'mcp.reverse.v1'
export const DAEMON_CAPABILITIES: readonly string[] = [
  TERMINAL_IDENTITY_CAPABILITY,
  BINARY_WRITE_CAPABILITY,
  GUARDED_FOREGROUND_COMMAND_CAPABILITY,
  'terminal.program-status.v1',
  OWNER_PROOF_CAPABILITY,
  MCP_REVERSE_CAPABILITY
]

/** The original handover implementation already verified terminal pins. */
export function verifiesTerminalIdentity(endpoint: DaemonIdentity): boolean {
  return !!endpoint.capabilities?.some((c) => c === TERMINAL_IDENTITY_CAPABILITY || c === HANDOVER_CAPABILITY)
}

export type HelloResponse =
  | { type: 'hello'; ok: true; daemon: DaemonIdentity; capabilities?: string[] }
  | { type: 'hello'; ok: false; error: string; retryable?: boolean }

export type DaemonRequestFrame = { id: string; type: string; payload?: unknown }
export type DaemonResponseFrame =
  | { id: string; ok: true; payload: unknown }
  | { id: string; ok: false; error: string; code?: string }

/** Output kept for the history files between two writes (Orca: PendingOutputRecord). */
export type PendingOutputRecord =
  | { kind: 'output'; data: string }
  | { kind: 'resize'; cols: number; rows: number }
  | { kind: 'clear' }

/** Per-terminal values, the daemon's counterpart of tmux pane options (@moshi_state, ...). */
export type TerminalOptions = Record<string, string>

export type TerminalIdentity = DaemonTerminalIdentity & { id: string; pid: number }

export type ExpectedTerminal = {
  expectedLineageId?: string
  expectedGeneration?: number
  expectedPid?: number
}

export function expectedTerminal(terminal?: TerminalIdentity): ExpectedTerminal {
  // A claimed cold restore has a lineage and generation before it has a PID.
  return terminal ? {
    expectedLineageId: terminal.lineageId, expectedGeneration: terminal.generation,
    ...(terminal.pid === 0 ? {} : { expectedPid: terminal.pid }),
  } : {}
}

export type TerminalInfo = {
  restoring?: boolean
  /** Roster observation time. May stay unchanged across several terminal snapshots. */
  observedAtMs?: number
  /** Wall clock on the PTY host when this snapshot was taken. */
  daemonNowMs?: number
  /** Live OSC 7501 evidence; never reconstructed from history. */
  programStatus?: ProgramStatusSnapshot
  /** Active child/nested subagents recorded by this daemon terminal. */
  subagents?: SessionSubagent[]
  id: string
  name: string
  /** Shell (or command) process the terminal started; tmux's pane_pid. */
  pid: number
  cols: number
  rows: number
  createdAtMs: number
  lastActivityAtMs: number
  /** Clients currently attached for output. */
  attachedClients: number
  /** Directory reported by the shell (OSC 7), if any. */
  oscCwd: string | null
  title: string | null
  alternateScreen: boolean
  mouseTracking: boolean
  /** True for a terminal rebuilt from disk after the daemon that ran it died. */
  coldRestored: boolean
  /** True once Moshi's shell integration reported OSC 133;A and no user input followed it. */
  shellPromptReady?: boolean
  /** Daemon-owned terminal continuity and Agent resume progress, never pane options. */
  daemon?: DaemonTerminalState
  options: TerminalOptions
}

export type ProcessInfo = {
  /** Foreground program name, normalised as tmux's pane_current_command. */
  foreground: string
  foregroundPid: number | null
  /** Root process (tmux's pane_pid). */
  pid: number
  /** Working directory of the foreground process, as tmux's pane_current_path. */
  cwd: string | null
  /** Whether a claude or codex program runs anywhere under the root process. */
  agentInTree: boolean
  /** Nested child agent processes detected beneath an ancestor agent in this terminal's process tree. */
  nestedAgents?: NestedAgentProcess[]
}

export type CreateTerminalRequest = {
  /** Terminal id; generated when absent. Must match TERMINAL_ID_PATTERN (no dots-only id). */
  id?: string
  name?: string
  cwd?: string
  cols: number
  rows: number
  env?: Record<string, string>
  /** Program to run instead of the login shell, through `$SHELL -lc` like tmux. */
  command?: string
}

/** Values that must hold (null: must be unset) for a guarded write to go through. */
export type OptionExpectation = Record<string, string | null>

export type GuardedWriteResult = { result: 'sent' } | { result: 'stale'; options: TerminalOptions }

/**
 * What a guarded write requires of the terminal, all checked in the daemon in one synchronous turn
 * right before the first byte is written (the tmux version checked in a shell script right before
 * pasting). An exact command mismatch returns "busy" first. The foreground check then returns
 * "shell" for an unexpected shell or "busy" when a shell was required. Agent tree checks can
 * return "not_agent" and state or sequence checks can return "stale".
 */
export type GuardedWriteExpect = {
  /** A restore must not deliver an old process's input into a new generation with reused seq. */
  identity?: DaemonTerminalIdentity
  /** Allowed @moshi_state values; "" stands for unset or empty (tmux `case "$st" in idle|'')`). */
  state?: string[]
  /**
   * @moshi_seq must equal this. A number compares like `${seq:-0}` (unset or empty counts as 0);
   * a string compares raw, unset being "" (tmux `"$s" = "working|$seq"`).
   */
  seq?: number | string
  /** @moshi_permseq must equal this; unset counts as "". */
  permissionSeq?: string
  /**
   * "agent": the foreground program must not be a shell (tmux sendText); "shell": it must be one
   * (startAgent); "any" (default): no check.
   */
  foreground?: 'agent' | 'shell' | 'any'
  /** Exact normalized foreground command name required at write time. */
  foregroundCommand?: string
  /**
   * A claude or codex program must run: as the foreground program (claude*, codex*, or Claude's
   * native build named by its version x.y.z), or anywhere under the terminal's root process
   * (tmux pasteText). A shell or nothing in the foreground always fails.
   */
  agentInTree?: boolean
  /** `command -v <name>` must succeed under this PATH (startAgent); fails as "unavailable". */
  command?: { name: string; path: string }
}

/** One write of a guarded write, in order. */
export type GuardedWriteStep =
  /**
   * tmux load-buffer + paste-buffer -p: line feeds become carriage returns, bracketed only when the
   * program turned bracketed paste on. With `mark`, "\n\n[moshi:<@moshi_bind>]" is appended and
   * the terminal's 12-hex @moshi_bind is created when missing (tmux sendText --mark).
   */
  | { paste: string; mark?: boolean }
  /** tmux send-keys -l. */
  | { literal: string }
  /** tmux send-keys with key names (encoded for the program's cursor-key mode). */
  | { keys: string[] }
  /** Wait before the next step (at most 2000 ms); nothing is re-checked after it, as with tmux. */
  | { delayMs: number }

export type GuardedWriteRequest = { id: string; expect: GuardedWriteExpect; steps: GuardedWriteStep[] }

export type GuardedWriteResponse =
  | { result: 'sent'; options: TerminalOptions }
  | {
      result: 'shell' | 'busy' | 'not_agent' | 'stale' | 'unavailable' | 'gone'
      options: TerminalOptions
      /** Foreground program name the check saw (tmux pane_current_command). */
      foreground: string
    }

export type HookAgentName = 'codex' | 'claude' | 'antigravity'

export type HookSubagentOrigin = {
  /** 'nested': another CLI agent running inside the parent agent's process tree; 'subagent': native subagent payload/event. */
  kind: 'nested' | 'subagent'
  /** Stable identifier within the parent terminal (e.g. payload agent_id or `nested:<agent>:<pid>`). */
  id: string
  /** Optional role/type/title extracted from the hook payload. */
  title?: string
  /** Process ID of the child agent when known (used for live process pruning). */
  pid?: number
}

/** A hook event recorded by moshi-pane, with the rules of the tmux hook script (hook v14). */
export type HookEventRequest = {
  id: string
  agent: HookAgentName
  event: string
  /** Permission command or tool name, already cut as the hook script cuts it. */
  detail: string
  /** Raw payload of Stop / PermissionRequest (absent when too large; read from the file then). */
  payload?: string
  /** Epoch seconds including fractional milliseconds for @moshi_ts; defaults to the daemon clock. */
  nowSec?: number
  /** The Agent's process: the program the terminal's shell runs that the hook was called from. */
  agentPid?: number
  /** What the payload says about the Agent's conversation, for its resume record. */
  session?: AgentSessionFacts
  /** MOSHI_LAUNCH_ID in the Agent's environment: the launch Moshi typed it with, if it did. */
  launchId?: string
  /** Present when this hook came from a nested CLI agent or native subagent rather than the root terminal owner. */
  subagent?: HookSubagentOrigin
}

export type DaemonScreenSnapshot = Pick<TerminalChunk, 'snapshotId' | 'snapshotTailLines' | 'snapshotCommandMarks'>

type WithoutConnection<T> = T extends { connectionId: string } ? Omit<T, 'connectionId'> : never
export type DaemonShellEvent = WithoutConnection<TerminalShellEvent>

export type AttachBarrier = { generation: number; attachmentId: string; snapshotSeq: number }

export type DaemonRequestMap = {
  /** acceptingTerminals: false once retired (absent from older daemons). */
  ping: { request: undefined; response: DaemonIdentity & { terminals: number; restoring?: number; acceptingTerminals?: boolean } }
  list: { request: undefined; response: TerminalInfo[] }
  info: { request: { id: string }; response: TerminalInfo }
  create: { request: CreateTerminalRequest; response: TerminalInfo }
  /**
   * Snapshot plus live output. A client keeps one subscription per terminal, however many views
   * it shows the terminal in: attaching again (another view, or a view redrawing after a gap)
   * keeps the subscription and only takes a new snapshot. With `attachmentId` the daemon puts an
   * `attached` event carrying it into the client's stream at the snapshot's position (and echoes
   * the id in the reply): that view's live output is exactly what follows the marker.
   */
  attach: {
    request: ExpectedTerminal & { id: string; scrollbackRows?: number; attachmentId?: string; screenViewport?: boolean }
    response: { info: TerminalInfo; snapshot: TerminalSnapshot; screen?: DaemonScreenSnapshot; exited?: boolean } & Partial<AttachBarrier>
  }
  detach: {
    request: { id: string }
    /** Older pause-output.v1 daemons only acknowledge the attachment. */
    response: { detached: boolean; streamSeq?: number; resizeGeneration?: number; cols?: number; rows?: number }
  }
  /** `binary`: each character of `data` is one byte, written as is (X10 mouse reports), not UTF-8. */
  write: {
    request: ExpectedTerminal & { id: string; data: string; binary?: boolean; waitForWrite?: boolean }
    /** Legacy written=true confirms enqueue only. An accepted write must never be resent. */
    response: {
      written: boolean
      accepted?: boolean
      acceptedThrough?: number
      writtenThrough?: number
      availableBytes?: number
      flushed?: boolean
    }
  }
  resize: { request: ExpectedTerminal & { id: string; cols: number; rows: number }; response: { resized: boolean } }
  kill: { request: { id: string }; response: { killed: boolean } }
  rename: { request: { id: string; name: string }; response: TerminalInfo }
  snapshot: { request: { id: string; scrollbackRows?: number }; response: TerminalSnapshot }
  capture: {
    request: { id: string; historyLines?: number; escapes?: boolean }
    response: { text: string }
  }
  sendText: {
    request: {
      id: string
      text: string
      /** Bracket the text when the program asked for bracketed paste (tmux paste-buffer -p). */
      paste?: boolean
      expect?: OptionExpectation
    }
    response: GuardedWriteResult
  }
  sendKeys: {
    request: { id: string; keys: string[]; expect?: OptionExpectation }
    response: GuardedWriteResult
  }
  getOptions: { request: { id: string }; response: TerminalOptions }
  setOptions: {
    request: { id: string; set: Record<string, string | null>; expect?: OptionExpectation }
    response: { ok: boolean; options: TerminalOptions }
  }
  findByOption: { request: { key: string; value: string }; response: string[] }
  processInfo: { request: { id: string }; response: ProcessInfo }
  /** Check and write in one daemon turn (fill, paste, approval and menu keys, Agent start). */
  guardedWrite: { request: GuardedWriteRequest; response: GuardedWriteResponse }
  /** Hook event from moshi-pane: state, agent, event, seq+1, permseq, ts and detail at once. */
  hookEvent: { request: HookEventRequest; response: { applied: boolean; seq: number } }
  /**
   * A state Moshi detected itself, only if @moshi_seq (unset or non-numeric: 0) still equals
   * expectSeq: state, event, seq+1, and permseq/detail cleared (tmux markState).
   */
  markState: {
    request: { id: string; state: 'idle' | 'working'; event: string; expectSeq: number }
    response: { marked: boolean }
  }
  /**
   * Moshi is typing this Agent's command in the terminal (null: it did not after all). The Agent
   * that reports from it first keeps the recipe in its resume record.
   */
  noteAgentLaunch: {
    /** `launchId`: MOSHI_LAUNCH_ID in the typed command's environment; only its Agent gets the recipe. */
    request: { id: string; launch: AgentLaunchRecipe | null; launchId?: string }
    response: { noted: boolean }
  }
  /** The last Stop / PermissionRequest payload: kept from hookEvent, else the hook's file. */
  readPayload: {
    request: { id: string; kind: 'stop' | 'permission' }
    response: { payload: string | null }
  }
  /**
   * Cold-restore now the terminals whose daemon is gone (as at start): another version's daemon
   * that died while this one runs. Answers the ids restored.
   */
  restoreOrphans: { request: undefined; response: { restored: string[] } }
  /** Exit once the last terminal is gone, whoever is connected (a newer daemon took over). */
  retire: { request: undefined; response: { retiring: boolean } }
  shutdown: { request: { killTerminals?: boolean }; response: { shuttingDown: boolean } }
}

export type DaemonScreenRequestMap = {
  screenText: { request: { id: string; historyLines?: number }; response: { text: string } }
  screenModes: { request: { id: string }; response: TerminalModes }
  screenHistoryPage: {
    request: { id: string } & Omit<TerminalHistoryPageRequest, 'connectionId'>
    response: TerminalHistoryPageResponse
  }
}

type TargetedRequests = DaemonRequestMap & DaemonScreenRequestMap
export type DaemonClientRequestMap = {
  [K in keyof TargetedRequests]: TargetedRequests[K]['request'] extends { id: string }
    ? TargetedRequests[K] & { request: ExpectedTerminal }
    : TargetedRequests[K]
} & {
  clearInputInterrupted: { request: { id: string; notificationId: string } & ExpectedTerminal; response: { cleared: boolean } }
  handoverStatus: { request: { transactionId: string }; response: { decision: 'pending' | 'cancel' | 'unknown' | 'committed'; terminals?: TerminalIdentity[] } }
  prepareHandover: { request: undefined; response: { ticket: string; transactionId?: string } }
  handover: { request: { ticket: string }; response: { ids: string[]; terminals: TerminalIdentity[] } }
}
export type DaemonClientRequestType = keyof DaemonClientRequestMap

export type DaemonRequestType = keyof DaemonRequestMap

export type DaemonEvent = { streamSeq?: bigint } & (
  | { type: 'event'; event: 'data'; sessionId: string; data: string }
  | { type: 'event'; event: 'exit'; sessionId: string; exitCode: number; signal: number | null; exitStatusUnknown?: boolean; terminal?: TerminalIdentity }
  /** Output for this session was dropped for a stalled reader; take a fresh snapshot. */
  | { type: 'event'; event: 'dataGap'; sessionId: string }
  /** The stream position of an attach's snapshot: output after this is not in it. */
  | { type: 'event'; event: 'attached'; sessionId: string; attachmentId: string; generation?: number; snapshotSeq?: number }
  | { type: 'event'; event: 'shell'; sessionId: string; shell: DaemonShellEvent }
  | { type: 'event'; event: 'created'; sessionId: string; info: TerminalInfo }
  | { type: 'event'; event: 'closed'; sessionId: string; terminal?: TerminalIdentity }
  | { type: 'event'; event: 'inputInterrupted'; sessionId: string; terminal?: TerminalIdentity; notificationId?: string }
  /** A different local Main initiated the same-engine transfer. */
  | { type: 'event'; event: 'handoverStart' | 'handoverCancel'; sessionId: string; transactionId?: string; target?: { pid: number; nonce: string; startedAtMs: number }; terminals?: TerminalIdentity[] }
  | { type: 'event'; event: 'handover' | 'handoverUnknown'; sessionId: string; transactionId?: string; ids: string[]; terminals: TerminalIdentity[]; target: { pid: number; nonce: string; startedAtMs: number } }
  | { type: 'event'; event: 'options'; sessionId: string; options: TerminalOptions }
  | { type: 'event'; event: 'programStatus'; sessionId: string; programStatus?: ProgramStatusSnapshot }
  | { type: 'event'; event: 'subagents'; sessionId: string; subagents: SessionSubagent[]; observedAtMs?: number }

)

/**
 * A terminal id names its history directory, so it must be one plain path segment: "." and ".."
 * (and any other dots-only name) are refused.
 */
export const TERMINAL_ID_PATTERN = /^(?!\.+$)[A-Za-z0-9_.-]{1,64}$/
