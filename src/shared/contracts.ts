import { notificationChannels } from "./settings/notification-channels";
import { appearanceChannels } from "./settings/appearance-channels";
import { statsChannels } from "./settings/stats-channels";
import { attachmentChannels } from "./attachments";
import type { TerminalAgentId } from "./agent-catalog";
import type { CloudExecutionTarget, CloudSessionRef } from "./cloud-sessions";
export * from "./cloud-sessions";
export { attachmentChannels, attachmentEventChannels, attachmentInvokeChannels } from "./attachments";
export type Language = "zh-CN" | "en";
export type AppearancePreference = "system" | "dark" | "light";
export type ColorScheme = "dark" | "light";

export const taskStages = [
  "plan",
  "design",
  "develop",
  "verify",
  "human_review",
  "done",
] as const;

export const unclassifiedTaskStage = "unclassified";

export type TaskStage = string;
export type TaskPriority = "low" | "medium" | "high";

export interface BoardStageRecord {
  id: TaskStage;
  labelZh: string;
  labelEn: string;
  color: string;
}

export const defaultBoardStages: readonly BoardStageRecord[] = [
  { id: "plan", labelZh: "计划", labelEn: "Plan", color: "#6b756f" },
  { id: "design", labelZh: "设计", labelEn: "Design", color: "#9975ff" },
  { id: "develop", labelZh: "开发", labelEn: "Develop", color: "#45a4ff" },
  { id: "verify", labelZh: "验证", labelEn: "Verify", color: "#ffbd59" },
  { id: "human_review", labelZh: "人工审核", labelEn: "Human Review", color: "#ff875f" },
  { id: "done", labelZh: "完成", labelEn: "Done", color: "#30f276" },
  {
    id: unclassifiedTaskStage,
    labelZh: "未分类",
    labelEn: "Uncategorized",
    color: "#7d8781",
  },
];

export interface TaskChecklistItem {
  id: string;
  title: string;
  done: boolean;
}

export interface TaskRecord {
  id: string;
  title: string;
  description?: string;
  /** Manual business completion, independent from the linked terminal runtime. */
  completed?: boolean;
  stage: TaskStage;
  priority: TaskPriority;
  checklist: TaskChecklistItem[];
  repo?: string;
  sessionId?: string;
  createdAt: string;
  updatedAt: string;
}

export type AuthKind = "ssh-agent" | "private-key" | "password";
export type PreferredTransport = "mosh" | "ssh";
/**
 * What keeps a host's new sessions alive between attaches: tmux, or the Moshi daemon (a
 * background process of Moshi's that owns the terminals). Only this Mac can use the daemon for now.
 */
export type SessionKeeper = "tmux" | "daemon";

export interface HostRecord {
  id: string;
  displayName: string;
  address: string;
  sshPort: number;
  username: string;
  authKind: AuthKind;
  authRef?: string;
  privateKeyPath?: string;
  preferredTransport: PreferredTransport;
  /** Defaults to true for host records created before this preference existed. */
  autoConnect?: boolean;
  /**
   * Absent on records saved before this setting existed: those keep tmux, this Mac's included, as
   * before the upgrade. Only a new host that is this Mac is saved with "daemon" by default (see
   * `hostSessionKeeper`, `proposedSessionKeeper`).
   */
  sessionKeeper?: SessionKeeper;
  createdAt: string;
  updatedAt: string;
}

export type HostRuntimeState =
  | "connecting"
  | "syncing"
  | "online"
  | "offline"
  | "disconnected";

export type SessionRuntimeState =
  | "ready"
  | "unknown"
  | "connecting"
  | "working"
  | "idle"
  | "completed"
  | "waiting"
  | "failed"
  | "disconnected"
  | "unavailable";

/** The Moshi worktree a session was launched in, kept so the sidebar groups it immediately before git finishes scanning. */
export interface SessionWorktreeOrigin {
  /** Main checkout path of the repository. */
  repo: string;
  /** Linked worktree root path. */
  path: string;
  /** Initial branch name when created. */
  branch?: string;
  /** Host SSH destination (`hostConnectionKey`) when created, so editing a host does not reuse stale origins. */
  connectionKey?: string;
  /** Epoch milliseconds when created; once a successful scan runs at or after this time, Git's answer is authoritative. */
  createdAt?: number;
}

export interface SessionRecord {
  /** Runtime evidence only; stored settings/records do not need a schema change. */
  programStatus?: import("./program-status/state").ProgramStatusSnapshot;
  turnStateSource?: "hook" | "program-status";
  id: string;
  /** "moshi": a terminal kept by the Moshi daemon; its `tmuxPane` names the daemon terminal. */
  provider: SessionProvider;
  hostId: string;
  remoteSessionId: string;
  displayName?: string;
  agentType?: string;
  cwd?: string;
  tmuxPane?: string;
  runtimeState: SessionRuntimeState;
  attentionType?: "permission" | "plan" | "question";
  pendingTool?: string;
  /** ISO timestamp when this session (or its backing terminal) was created. */
  createdAt?: string;
  lastActivityAt?: string;
  preview?: string;
  taskId?: string;
  /** Present when a Moshi agent hook reports this session's state; it wins over terminal-activity guesses. */
  hookState?: SessionHookState;
  /** Active child/nested subagents observed via hooks, OSC 7501, or process-tree discovery. */
  subagents?: import("./subagent-roster").SessionSubagent[];
  /** Worktree metadata captured when launched into a new worktree, so sidebar grouping never flashes ungrouped. */
  worktree?: SessionWorktreeOrigin;
  /** Managed cloud execution metadata; persisted separately to survive downgrades and never degrade to local. */
  cloud?: CloudSessionRef;
  /** Main-process resolved provider account profile id ("system" or managed profile id). */
  accountId?: string;
}

export type SessionProvider = "ccmux" | "tmux" | "shell" | "moshi";

export interface SessionHookState {
  paneId: string;
  /** The request still open when parallel tool hooks advance seq. */
  permissionSeq?: number;
  state: "idle" | "working" | "waiting_permission";
  seq: number;
  event?: string;
}

export interface HostSnapshot {
  host: HostRecord;
  runtimeState: HostRuntimeState;
  sessions: SessionRecord[];
  lastSyncedAt?: string;
  error?: string;
  /** A status line about the host that is not an error: a remote daemon's deploy progress, a warning. */
  notice?: string;
}

export interface AppSnapshot {
  tasks: TaskRecord[];
  stages: BoardStageRecord[];
  hosts: HostSnapshot[];
  language: Language;
}

export interface CreateTaskInput {
  title: string;
  description?: string;
  priority?: TaskPriority;
  stage?: TaskStage;
}

export interface CreateBoardStageInput {
  title: string;
}

export interface MoveBoardStageInput {
  stageId: string;
  beforeStageId: string;
}

export interface RenameBoardStageInput {
  stageId: string;
  title: string;
  language: Language;
}

export interface UpdateTaskInput {
  taskId: string;
  update: {
    title?: string;
    description?: string;
    completed?: boolean;
    priority?: TaskPriority;
    repo?: string;
    checklist?: TaskChecklistItem[];
  };
}

export interface MoveTaskInput {
  taskId: string;
  stage: TaskStage;
  beforeTaskId?: string;
}

export interface LinkTaskSessionInput {
  taskId: string;
  sessionId?: string;
}

export interface SaveHostInput {
  hostId?: string;
  displayName: string;
  address: string;
  sshPort: number;
  username: string;
  authKind: AuthKind;
  privateKeyPath?: string;
  password?: string;
  privateKeyPassphrase?: string;
  preferredTransport: PreferredTransport;
  /** Ignored for hosts other than this Mac, which keep tmux for now. */
  sessionKeeper?: SessionKeeper;
  /** When true (and `hostId` is omitted), fail instead of silently overwriting an existing host with the same SSH identity. */
  createOnly?: boolean;
}

export interface MoveHostInput {
  hostId: string;
  beforeHostId?: string;
}

export interface SetHostConnectionInput {
  hostId: string;
}

export interface CreateSessionInput {
  taskId?: string;
  hostId: string;
  kind: "tmux" | "shell" | "moshi";
  name: string;
  cwd?: string;
  tmuxTarget?: string;
  /** The catalog Agent the new-session page started in it, for one Moshi's hooks do not name. */
  agentType?: string;
  /** Worktree origin when launched into a new Moshi worktree. */
  worktree?: SessionWorktreeOrigin;
  /** Internal main-process cloud metadata (rejected on external session:create IPC). */
  cloud?: CloudSessionRef;
  /** Internal main-process resolved account id (rejected on external session:create IPC). */
  accountId?: string;
}

/** What starts in a session made on the new-session page: an Agent of the catalog, or only the shell. */
export type CustomSessionAgent = `custom:${string}`;
export type NewSessionAgent = TerminalAgentId | CustomSessionAgent | "shell";

export const CUSTOM_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/u;

export function isCustomSessionAgent(value: unknown): value is CustomSessionAgent {
  return typeof value === "string" && value.startsWith("custom:") && CUSTOM_AGENT_ID_PATTERN.test(value.slice(7));
}
/** Thinking depth passed to Claude Code (`--effort`), Codex (`model_reasoning_effort`) or a catalog Agent's effort flag. */
export const NEW_SESSION_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type NewSessionEffort = typeof NEW_SESSION_EFFORTS[number];
/**
 * How the Agent may act, as its own launch flags set it. "default" passes none (the Agent's own
 * settings decide); "read-only" is Claude's plan mode or Codex's read-only sandbox; "auto" is
 * Claude Code's auto mode or Codex's workspace-write sandbox asking on request; "full" skips
 * Claude's permission checks or runs Codex without sandbox and approvals.
 */
export type NewSessionPermission = "default" | "read-only" | "auto" | "full";

/**
 * A kept session (the host's keeper: tmux or the Moshi daemon) made on the new-session page, with
 * Claude Code or Codex started in it and the composer's text as its first message. Desktop only:
 * the phone keeps creating sessions with `session:create` and `tmux:create`.
 */
export interface StartSessionInput {
  hostId: string;
  /** Absolute directory on the host; absent: the home directory. */
  directory?: string;
  /** "worktree": a new git worktree and branch `moshi/<id>` of `directory`'s repository. */
  checkout?: "current" | "worktree";
  /** The branch a new worktree starts from (`refs/heads/…`); absent: the checkout's HEAD. */
  baseRef?: string;
  /** A remote branch a new worktree starts from (`refs/remotes/<remote>/<branch>`), fetched first. */
  baseRemote?: string;
  /** A commit a new worktree starts from. */
  baseCommit?: string;
  /** A new worktree's task: its branch becomes `moshi/<task made safe>` and its folder `<repo>-<task>`. */
  taskName?: string;
  /** A new worktree's branch, as typed, instead of the derived one. */
  branchName?: string;
  /** false: the repository's setup script is not run in the new worktree this time. */
  runSetup?: boolean;
  /** The session's name; absent: a free one made from the directory and the Agent. */
  name?: string;
  agent: NewSessionAgent;
  /** A model id of the Agent's CLI; absent: its own default. */
  model?: string;
  effort?: NewSessionEffort;
  permission?: NewSessionPermission;
  /** The Agent's first message; for "shell", a command typed into the new shell. */
  prompt?: string;
  /** Optional structured chat id being continued in a terminal; main resolves its pinned account env. */
  continueChatId?: string;
  /** Managed cloud target (Codex Cloud / AGY Cloud); forces terminal launch on the local host. */
  cloud?: CloudExecutionTarget;
  /** Controlled local staged image paths passed to cloud CLIs via `-i` (validated inside localImageDirectory). */
  imagePaths?: string[];
  taskId?: string;
}

/**
 * What became of the Agent launch (or the shell's first command) in a session just made: "sent"
 * typed (and, for an Agent, seen taking over or not refused), "unavailable" the host has no such
 * command, "busy" / "copy_mode" the terminal was not at its shell, "failed" an error.
 */
export type StartSessionLaunch = "none" | "sent" | "unavailable" | "busy" | "copy_mode" | "failed";

export interface StartSessionResult extends AppSnapshot {
  startedSessionId: string;
  launch: StartSessionLaunch;
  launchError?: string;
  /** `includeFailed`: the files `.worktreeinclude` names could not be copied in. */
  worktree?: NewWorktreeOutcome;
}

export interface CreateSessionResult extends AppSnapshot {
  createdSessionId: string;
}

/** What a new worktree got: its branch, and how its copies, shared directories and setup went. */
export interface NewWorktreeOutcome {
  /** The repository's main checkout path, when known. */
  repo?: string;
  path: string;
  branch: string;
  base: string;
  /** The files `.worktreeinclude` names could not be copied in. */
  includeFailed?: boolean;
  /** The remote branch could not be fetched; the copy on the host was used. */
  fetchFailed?: boolean;
  /** Shared directories linked in (a clone or a symlink), and those left out with why. */
  shared?: { linked: string[]; skipped: Array<{ path: string; reason: string }> };
  /** The repository's setup script: run in the terminal first, not run, or could not be prepared. */
  setup?: "started" | "skipped" | "failed";
  /** The repository's worktree settings were saved for another machine behind this host: not used. */
  settingsUnconfirmed?: true;
}

export interface MoveSessionInput {
  sessionId: string;
  beforeSessionId?: string;
}

export interface TmuxSessionInfo {
  name: string;
  /** Agent identity and foreground process, when supplied by discovery. */
  agentType?: import("./agent-catalog").TerminalAgentId;
  currentCommand?: string;
  /** Which session keeper lists it; absent means tmux. */
  backend?: "tmux" | "moshi";
  /** Stable ID for a daemon terminal, including restores that keep an old display name. */
  terminalId?: string;
  /** For a reused daemon name, legacy name-based connections resolve to the primary terminal. */
  nameCollision?: "primary" | "secondary";
  windows: number;
  attachedClients: number;
  createdAt?: string;
  lastActivityAt?: string;
  /** Where it works: tmux's active pane directory, the daemon terminal's shell-reported one. */
  cwd?: string;
}

export interface CreateTmuxInput {
  hostId: string;
  name: string;
  cwd?: string;
}

export interface OpenTerminalInput {
  hostId: string;
  sessionId: string;
  columns: number;
  rows: number;
  /** Opts this view into generation-checked readiness. */
  viewNonce?: string;
}

export interface TerminalSubscribeInput {
  connectionId: string;
}

export interface TerminalSubscription extends TerminalSubscribeInput {
  generation: number;
}

export type TerminalDisconnectReason = "daemon-disconnected" | "route-changed" | "rpc-timeout";
export type TerminalExitReason = "process-exit" | TerminalDisconnectReason;
/** Older senders and PTYs without a reason send just the connection ID. */
export type TerminalExitPayload = string | {
  connectionId: string;
  reason: TerminalExitReason;
  exitCode?: number;
  exitStatusUnknown?: boolean;
  outputGap?: "ack-timeout";
};
export type TerminalExitListener = (
  connectionId: string,
  reason?: TerminalExitReason,
  exitCode?: number,
  exitStatusUnknown?: boolean,
) => void;

export interface TerminalAckInput extends TerminalSubscribeInput {
  chars: number;
  epoch: number;
}

/** "Retry" is a transient connection change; "ended" means the session itself is gone. */
export type TerminalOpenReply =
  | (TerminalSubscribeInput & { status?: "opened"; generation?: number; transport?: PreferredTransport | "daemon"; tmuxClient?: boolean })
  | { status: "ended" }
  | { status: "retry" };

export interface TerminalChunk {
  connectionId: string;
  data: string;
  /** The terminal is to be cleared and drawn from `data`, a snapshot of the screen and scrollback. */
  reset?: boolean;
  /** Grid on which the snapshot was serialized, before the viewer fits its current pane. */
  snapshotSize?: { columns: number; rows: number };
  /** DEC synchronized output mode at the snapshot cut, also encoded in the ANSI replay. */
  synchronizedOutputMode?: boolean;
  /** Report `chars` back on `terminalAck` with this `epoch` once drawn; the main process waits on it before sending more. */
  ack?: { chars: number; epoch: number };
  restoreLayer?: "viewport" | "full";
  /** This recovery skipped output. The next live chunk follows outputSeq, not the old screen. */
  outputGap?: "restore-overflow" | "restore-failed";
  /** Exclusive UTF-16 stream offset. A redraw does not advance the stream. */
  outputSeq?: number;
  snapshotId?: string;
  hasOlderHistory?: boolean;
  /** The daemon omitted earlier rows even though a full snapshot was requested. */
  scrollbackTruncated?: boolean;
  /** Number of normal-buffer rows in a viewport snapshot, before renderer clipping or reflow. */
  snapshotTailLines?: number;
  /** OSC 133 marks, with negative line offsets from the end of the replayed buffer. */
  snapshotCommandMarks?: { line: number; mark: "A" | "C" | "D" }[];
}

export interface TerminalHistoryPageRequest {
  connectionId: string;
  snapshotId: string;
  cursor?: string;
  lines: number;
}

export interface TerminalHistoryPageResponse {
  snapshotId: string;
  lines: string[];
  startLine: number;
  nextCursor: string | null;
  done: boolean;
  staleSnapshot?: boolean;
  /** Older rows have expired, but the returned lines and earlier pages are still usable. */
  truncated?: boolean;
}

/** What a shell with Moshi's prompt marks (or any program ringing the bell) tells about itself. */
export type TerminalShellEvent =
  | { connectionId: string; kind: "cwd"; path: string }
  | { connectionId: string; kind: "command-start" }
  | { connectionId: string; kind: "command-end"; exitCode?: number; durationMs?: number }
  | { connectionId: string; kind: "bell" };

/** "vertical" puts the two halves side by side, "horizontal" one above the other (Orca's naming). */
export type TerminalSplitDirection = "vertical" | "horizontal";

export type TerminalSplitNode =
  | { type: "leaf"; leafId: string }
  | {
      type: "split";
      direction: TerminalSplitDirection;
      first: TerminalSplitNode;
      second: TerminalSplitNode;
      /** The first half's share, 0–1; half when absent. */
      ratio?: number;
    };

/** How a terminal tab is split; each leaf is a session. Kept by the session the tab belongs to. */
export interface TerminalSplitLayout {
  root: TerminalSplitNode;
  activeLeafId: string;
  /** A pane shown over the whole tab for now (⌘⇧⏎). */
  expandedLeafId?: string;
}

/** A directory the user added to the sidebar's 项目 list: one directory on one host. */
export interface SidebarProjectDirectory {
  hostId: string;
  /** Absolute, or starting with `~`. */
  path: string;
}

/**
 * A folder the user made in the sidebar's 会话 list. It holds sessions and structured chats from
 * any host, by id (a chat as `chat:<id>`), in the order shown.
 */
export interface SidebarFolder {
  id: string;
  name: string;
  items: string[];
}

/**
 * The sidebar's 会话 list as the user shaped it (sidebar-projects.json). Every session sits in a
 * folder: one the user made (`folders`), else the folder of its machine, named after the host
 * unless the user renamed it (`hostFolderNames`). `expanded` holds the folders opened by hand
 * (`folder:<id>`, `host:<hostId>`). `directories` are the project directories added before
 * folders existed; kept so New Session still offers them.
 */
export interface SidebarProjectsState {
  /** Directory/repository paths in display order per host; unlisted paths append. */
  directoryOrders?: Record<string, string[]>;
  /** Mixed session:<id> / chat:<id> order per <hostId> NUL <directory/worktree path>. */
  sessionOrders?: Record<string, string[]>;
  /** Directories kept in their machine's list even with nobody working there (固定). */
  directories: SidebarProjectDirectory[];
  /** Folders opened by hand: the user's (`folder:<id>`) and machines' (`host:<hostId>`). */
  expanded: string[];
  /** Directory folders inside a machine (`<hostId>\0<path>`) folded by hand; they start open. */
  collapsed?: string[];
  folders?: SidebarFolder[];
  hostFolderNames?: Record<string, string>;
  /** Worktrees made outside Moshi the user chose to show in the sidebar (显示). */
  shownWorktrees?: SidebarProjectDirectory[];
  /** Worktrees pinned to the top of their repository (after main checkout), kept visible even with 0 sessions. */
  pinnedWorktrees?: SidebarProjectDirectory[];
  /** Worktree keys currently hibernated / sleeping. */
  sleepingWorktrees?: string[];
  /** Worktree keys manually marked as unread. */
  unreadWorktrees?: string[];
  /** Worktree keys with OS notifications muted (passive sidebar dots remain). */
  mutedWorktrees?: string[];
  /** Repositories/projects hidden from Moshi's sidebar (files on disk are untouched). */
  hiddenProjects?: SidebarProjectDirectory[];
  /** Per-worktree workflow status keyed by worktreeKey (`<hostId>\0<path>\0worktree`) or workspace key. */
  worktreeStatuses?: Record<string, import("./worktrees").WorktreeWorkflowStatus>;
  /** Custom Orca-style workspace board status columns (defaults to Todo / In progress / In review / Done). */
  workspaceStatuses?: import("./worktrees").WorkspaceStatusDefinition[];
  /** Per-worktree/workspace manual sort rank for drag-and-drop ordering on the board and sidebar. */
  worktreeManualOrders?: Record<string, number>;
  /** Persisted Workspace Board column width in pixels (220–520). */
  workspaceBoardColumnWidth?: number;
  /** Persisted Workspace Board sort order ("recent" | "manual" | "name"). */
  workspaceBoardSortBy?: import("./worktrees").WorkspaceBoardSortBy;
  /** Persisted Workspace Board filters (hide sleeping, hide main checkout, repo/host filters). */
  workspaceBoardFilters?: import("./worktrees").WorkspaceBoardFilters;
  /** Opt-in keys explicitly added to the Workspace Board (independent of sidebar status pills). */
  workspaceBoardKeys?: string[];
  /** Persisted Workspace Board display settings (directory path depth, inline summary visibility). */
  workspaceBoardDisplay?: import("./worktrees").WorkspaceBoardDisplaySettings;
  sidebarViewSettings?: import("./worktrees").SidebarViewSettings;
  /** Per-worktree custom display title and notes keyed by worktreeKey. */
  worktreeDetails?: Record<string, import("./worktrees").WorktreeDetails>;
  /** Parent-child hierarchy between worktrees: child worktreeKey → parent worktreeKey. */
  worktreeParents?: Record<string, string>;
  /** Repository/project group membership: projectKey (`<hostId>\0<repo>`) → user folder id. */
  worktreeGroups?: Record<string, string>;
}

/**
 * Where each session tmux or the Moshi daemon keeps on a host is now, by session id: the directory
 * of the terminal that stands for it (tmux's `pane_current_path`, the daemon terminal's). Answered
 * by session:directories from the terminals host sync lists; never written into a session record.
 */
export type SessionDirectories = Record<string, string>;

export interface SplitTerminalInput {
  /** The pane being split; the new pane's session is of the same kind, on the same host. */
  sessionId: string;
  /** Where the shell in that pane is, when it said so. A tmux pane's own directory comes first. */
  cwd?: string;
}

export interface TerminalErrorEvent {
  connectionId?: string;
  kind?: "transport" | "input-blocked";
  message: string;
}

export type WorkbenchItemKind =
  | "terminal"
  | "file"
  | "markdown-preview"
  | "pdf"
  | "image"
  | "git-diff"
  | "git-graph"
  | "git-commit";

export interface WorkbenchItemRecord {
  id: string;
  kind: WorkbenchItemKind;
  title: string;
  sessionId?: string;
  path?: string;
  repositoryPath?: string;
  revision?: string;
  readOnly?: boolean;
  /** A text file opened at this line (1-based), e.g. from a path ⌘-clicked in a terminal. */
  line?: number;
}

export interface WorkbenchEntryRef {
  kind: "item" | "stack";
  id: string;
}

export interface WorkbenchPaneState {
  id: string;
  entries: WorkbenchEntryRef[];
  activeEntryId?: string;
}

export interface WorkbenchTabStackState {
  id: string;
  paneId: string;
  customName?: string;
  itemIds: string[];
  activeItemId: string;
}

export type WorkbenchReviewCommentSide = "before" | "after";
export type WorkbenchReviewCommentStatus = "draft" | "filled" | "submitted" | "resolved";

export interface WorkbenchReviewComment {
  id: string;
  repositoryPath: string;
  path: string;
  revision?: string;
  side?: WorkbenchReviewCommentSide;
  line?: number;
  body: string;
  context?: string;
  status: WorkbenchReviewCommentStatus;
  deliveryId?: string;
  createdAt: string;
}

export interface HostWorkbenchState {
  version: 1;
  hostId: string;
  activeSessionId?: string;
  terminalPaneId?: string;
  layout: {
    kind: "single" | "vertical";
    ratio: number;
  };
  toolSidebar: {
    mode: "explorer" | "git" | "review" | "voice" | "hidden";
    side: "left" | "right";
    width: number;
    activityBarHidden?: boolean;
    explorerPath?: string;
    gitDirectory?: string;
    gitRepositoryPath?: string;
  };
  panes: WorkbenchPaneState[];
  items: WorkbenchItemRecord[];
  tabStacks: WorkbenchTabStackState[];
  reviewComments?: WorkbenchReviewComment[];
}

export interface GetHostWorkbenchInput {
  hostId: string;
}

export interface SaveHostWorkbenchInput {
  hostId: string;
  state: HostWorkbenchState;
}

export type RemoteFileKind = "directory" | "file" | "other";

export interface RemoteDirectoryEntry {
  name: string;
  path: string;
  kind: RemoteFileKind;
  symbolicLink: boolean;
  size: number;
  modifiedAt?: string;
}

export interface RemoteDirectoryListing {
  path: string;
  parentPath?: string;
  entries: RemoteDirectoryEntry[];
  truncated?: boolean;
  nextCursor?: string;
}

export interface ListRemoteDirectoryInput {
  hostId: string;
  path?: string;
  /** Omit to use the original bounded, single-page listing. */
  pageSize?: number;
  cursor?: string;
  /** Reusing a request ID supersedes a pending read in this window. */
  requestId?: string;
  cancel?: boolean;
}

export interface PickLocalDirectoryInput {
  /** Starting folder shown in the native directory dialog when it exists on this Mac. */
  defaultPath?: string;
}

export interface StageSessionImageInput {
  hostId: string;
  /** Base64-encoded image bytes (PNG, JPEG, GIF, WebP or TIFF). */
  data: string;
}

export interface ClipboardImageData {
  mimeType: "image/png" | "image/jpeg";
  /** Base64-encoded PNG or JPEG bytes ready for preview and staging. */
  data: string;
}

export interface ReadRemoteFileInput {
  hostId: string;
  path: string;
}

export interface RemoteFileContent {
  path: string;
  size: number;
  modifiedAt?: string;
  kind: "text" | "binary" | "too-large";
  content?: string;
  limitBytes: number;
}

export interface UploadRemoteFileInput {
  hostId: string;
  localPath: string;
  remoteDirectory: string;
}

export interface PasteTerminalImageInput {
  hostId: string;
  /** The terminal connection pasted into: a local daemon terminal takes the image as a local file. */
  connectionId?: string;
}

export interface UploadRemoteEntriesInput {
  hostId: string;
  remoteDirectory: string;
}

export interface DownloadRemoteFileInput {
  hostId: string;
  remotePath: string;
  kind: "file" | "directory";
}

export interface PrepareRemoteFileDragInput extends DownloadRemoteFileInput {}

export interface DeleteRemoteEntryInput {
  hostId: string;
  remotePath: string;
}

export interface OpenRemoteInVsCodeInput {
  hostId: string;
  remotePath: string;
}

export interface RemoteFileTransferResult {
  remotePath: string;
  name: string;
  size: number;
  kind: "file" | "directory";
}

export interface RemoteFileDownloadResult {
  status: "completed" | "cancelled";
  file?: RemoteFileTransferResult;
}

export type RemoteEntriesUploadResult =
  | { status: "cancelled" }
  | { status: "completed"; files: RemoteFileTransferResult[] };

export interface RemoteEntryDeleteResult {
  remotePath: string;
  kind: RemoteFileKind;
}

export interface PreparedRemoteFileDrag {
  token: string;
  remotePath: string;
  name: string;
  size: number;
  kind: "file" | "directory";
}

export interface RemoteGitChange {
  path: string;
  originalPath?: string;
  indexStatus: string;
  worktreeStatus: string;
}

export interface RemoteGitCommit {
  hash: string;
  shortHash: string;
  parentHashes: string[];
  authorName: string;
  authoredAt: string;
  refs: string[];
  subject: string;
}

export interface RemoteGitCommitFile {
  additions?: number;
  deletions?: number;
  isBinary?: boolean;
  path: string;
  originalPath?: string;
  status: string;
}

export interface RemoteGitStatus {
  headHash?: string;
  directory: string;
  repositoryPath?: string;
  branch?: string;
  branches?: string[];
  historyRef?: string;
  detached: boolean;
  changes: RemoteGitChange[];
  commits: RemoteGitCommit[];
  hasMoreCommits?: boolean;
}

export interface InspectRemoteGitInput {
  hostId: string;
  directory: string;
  historyOffset?: number;
  historyRef?: string;
}

export interface ReadRemoteGitDiffInput {
  scope?: "staged" | "unstaged" | "untracked";
  baseRevision?: string;
  originalPath?: string;
  hostId: string;
  repositoryPath: string;
  path: string;
  revision?: string;
}

export interface ReadRemoteGitCommitInput {
  hostId: string;
  repositoryPath: string;
  revision: string;
}

export interface RemoteGitDiff {
  scope?: ReadRemoteGitDiffInput["scope"];
  repositoryPath: string;
  path: string;
  revision?: string;
  content: string;
  truncated: boolean;
  limitBytes: number;
}

export interface RemoteGitCommitContent {
  repositoryPath: string;
  revision: string;
  content: string;
  files: RemoteGitCommitFile[];
  truncated: boolean;
  limitBytes: number;
}

export const ipcChannels = {
  runtimeProfileGet: "runtime-profile:get",
  snapshotGet: "snapshot:get",
  snapshotChanged: "snapshot:changed",
  languageSet: appearanceChannels.languageSet,
  windowAppearanceSet: appearanceChannels.windowAppearanceSet,
  skinGet: appearanceChannels.skinGet,
  skinApply: appearanceChannels.skinApply,
  skinImport: appearanceChannels.skinImport,
  skinRemove: appearanceChannels.skinRemove,
  skinExport: appearanceChannels.skinExport,
  externalOpen: "external:open",
  clipboardWriteText: "clipboard:write-text",
  /** Reads a clipboard image from the native pasteboard as PNG/JPEG base64 (desktop only). */
  clipboardReadImage: "clipboard:read-image",
  terminalPasteImage: "terminal:paste-image",
  taskCreate: "task:create",
  taskDelete: "task:delete",
  taskUpdate: "task:update",
  taskMove: "task:move",
  taskLinkSession: "task:link-session",
  stageCreate: "stage:create",
  stageMove: "stage:move",
  stageRename: "stage:rename",
  stageDelete: "stage:delete",
  hostSave: "host:save",
  hostRemove: "host:remove",
  hostMove: "host:move",
  hostSync: "host:sync",
  hostConnect: "host:connect",
  hostDisconnect: "host:disconnect",
  sessionCreate: "session:create",
  /** The new-session page: a kept session with an Agent started in it (desktop only). */
  sessionStart: "session:start",
  /** Stages a pasted image on the target host for the new-session composer (desktop only). */
  sessionStageImage: "session:stage-image",
  sessionDelete: "session:delete",
  sessionMove: "session:move",
  /** Where a host's kept sessions are now, for the sidebar's projects (desktop only, read only). */
  sessionDirectories: "session:directories",
  tmuxList: "tmux:list",
  tmuxCreate: "tmux:create",
  tmuxCaptureHistory: "tmux:capture-history",
  agentHistory: "agent:history",
  agentPaste: "agent:paste",
  /**
   * The chat view over an Agent in a terminal session (desktop only, never the phone's): the
   * pane's state and the record's new rows, a message typed in, the prompt it waits on and its
   * answer, Esc for the running turn, and a pasted image staged where the Agent can read it.
   * Older pages come from `agent:history`.
   */
  terminalChatRead: "terminal-chat:read",
  terminalChatSend: "terminal-chat:send",
  terminalChatPrompt: "terminal-chat:prompt",
  terminalChatAnswer: "terminal-chat:answer",
  terminalChatInterrupt: "terminal-chat:interrupt",
  terminalChatImage: "terminal-chat:image",
  tmuxPageWheel: "tmux:page-wheel",
  terminalOpen: "terminal:open",
  terminalSubscribe: "terminal:subscribe",
  terminalUnsubscribe: "terminal:unsubscribe",
  terminalReady: "terminal:ready",
  terminalWrite: "terminal:write",
  terminalResize: "terminal:resize",
  terminalAck: "terminal:ack",
  terminalClose: "terminal:close",
  terminalPark: "terminal:park",
  terminalFront: "terminal:front",
  terminalRestore: "terminal:restore",
  terminalHistoryPage: "terminal:history-page",
  terminalMirrorRead: "terminal:mirror-read",
  terminalSplit: "terminal:split",
  terminalEndSession: "terminal:end-session",
  terminalLayoutsGet: "terminal:layouts-get",
  terminalLayoutSet: "terminal:layout-set",
  sidebarProjectsGet: "sidebar-projects:get",
  sidebarProjectsSave: "sidebar-projects:save",
  /** 设置 › 统计和使用情况 (desktop only): the report, a scan, a provider switched on or off. */
  statsGet: statsChannels.statsGet,
  statsScan: statsChannels.statsScan,
  statsProviderSet: statsChannels.statsProviderSet,
  terminalData: "terminal:data",
  terminalExit: "terminal:exit",
  terminalError: "terminal:error",
  terminalShellEvent: "terminal:shell-event",
  workbenchGet: "workbench:get",
  workbenchSave: "workbench:save",
  /** Opens the native OS directory picker for this Mac (desktop only). */
  localDirectoryPick: "local-directory:pick",
  remoteDirectoryList: "remote-directory:list",
  remoteFileRead: "remote-file:read",
  remoteFileResolveLinks: "remote-file:resolve-links",
  remoteFileUpload: "remote-file:upload",
  remoteEntriesUpload: "remote-entries:upload",
  remoteFileDownload: "remote-file:download",
  remoteEntryDelete: "remote-entry:delete",
  remoteFileDragPrepare: "remote-file-drag:prepare",
  remoteFileDragStart: "remote-file-drag:start",
  remoteVsCodeOpen: "remote-vscode:open",
  remoteGitInspect: "remote-git:inspect",
  remoteGitDiffRead: "remote-git-diff:read",
  remoteGitCommitRead: "remote-git-commit:read",
  notificationShow: notificationChannels.notificationShow,
  /** Structured chats (desktop only): Claude Code or Codex run with no terminal. See shared/structured-chat.ts. */
  structuredChatList: "structured-chat:list",
  structuredChatCreate: "structured-chat:create",
  structuredChatSnapshot: "structured-chat:snapshot",
  structuredChatSend: "structured-chat:send",
  structuredChatAnswer: "structured-chat:answer",
  structuredChatInterrupt: "structured-chat:interrupt",
  structuredChatSetPermission: "structured-chat:set-permission",
  structuredChatSetOptions: "structured-chat:set-options",
  structuredChatReconnect: "structured-chat:reconnect",
  structuredChatSearchFiles: "structured-chat:search-files",
  structuredChatClear: "structured-chat:clear",
  structuredChatCompact: "structured-chat:compact",
  structuredChatRewind: "structured-chat:rewind",
  structuredChatLoadEarlier: "structured-chat:load-earlier",
  structuredChatClose: "structured-chat:close",
  /** Picks up a turn cut short, or calls off its automatic continue (RecoverStructuredChatInput). */
  structuredChatRecover: "structured-chat:recover",
  /** Syncs renderer chat runtime preferences (idleStopMinutes, inheritShellEnvironment, queueFollowUps) to main. */
  structuredChatRuntimeSettings: "structured-chat:runtime-settings",
  /** Per-chat message queue operations (desktop only). */
  structuredChatQueueReorder: "structured-chat:queue-reorder",
  structuredChatQueueEdit: "structured-chat:queue-edit",
  structuredChatQueueRemove: "structured-chat:queue-remove",
  structuredChatQueueSteer: "structured-chat:queue-steer",
  structuredChatQueueSendAll: "structured-chat:queue-send-all",
  structuredChatQueueResume: "structured-chat:queue-resume",
  /** On-demand redacted list of running background tasks / subagents for a local structured chat (main window only). */
  structuredChatRunningItems: "structured-chat:running-items",
  /** On-demand redacted tail log / step inspection for one registered running item (main window only). */
  structuredChatInspectRunningItem: "structured-chat:inspect-running-item",
  /** Main → window: a StructuredChatPatch. */
  structuredChatChanged: "structured-chat:changed",
  /** Desktop composer attachments (pick, inspect, clipboard, local/remote staging, progress). */
  attachmentPick: attachmentChannels.pick,
  attachmentInspect: attachmentChannels.inspect,
  attachmentReadClipboard: attachmentChannels.readClipboard,
  attachmentStage: attachmentChannels.stage,
  attachmentCancel: attachmentChannels.cancel,
  attachmentReadPreview: attachmentChannels.readPreview,
  attachmentOpenLocal: attachmentChannels.openLocal,
  attachmentProgress: attachmentChannels.progress,
} as const;

/** The structured chat's invoke channels; all of them desktop only. */
export const structuredChatInvokeChannels = [
  ipcChannels.structuredChatList,
  ipcChannels.structuredChatCreate,
  ipcChannels.structuredChatSnapshot,
  ipcChannels.structuredChatSend,
  ipcChannels.structuredChatAnswer,
  ipcChannels.structuredChatInterrupt,
  ipcChannels.structuredChatSetPermission,
  ipcChannels.structuredChatSetOptions,
  ipcChannels.structuredChatReconnect,
  ipcChannels.structuredChatSearchFiles,
  ipcChannels.structuredChatClear,
  ipcChannels.structuredChatCompact,
  ipcChannels.structuredChatRewind,
  ipcChannels.structuredChatLoadEarlier,
  ipcChannels.structuredChatClose,
  ipcChannels.structuredChatRecover,
  ipcChannels.structuredChatRuntimeSettings,
  ipcChannels.structuredChatQueueReorder,
  ipcChannels.structuredChatQueueEdit,
  ipcChannels.structuredChatQueueRemove,
  ipcChannels.structuredChatQueueSteer,
  ipcChannels.structuredChatQueueSendAll,
  ipcChannels.structuredChatQueueResume,
  ipcChannels.structuredChatRunningItems,
  ipcChannels.structuredChatInspectRunningItem,
] as const;
