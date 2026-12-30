// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Git worktrees in the sidebar and on the new-session page. Follows Orca's worktree model
// (docs/site/content/docs/model/worktrees.mdx, orca-yaml.mdx): branch names derived from a task
// name (src/main/ipc/worktrees/paths/worktree-name-sanitization.ts), worktrees made outside the app
// hidden until a session works in them or the user shows them
// (src/shared/worktree/visibility/worktree-visibility-resolution.ts), and per-repository shared
// directories and a setup script (Settings → Repository; src/main/git/worktrees/content-paths/
// worktree-shared-directories.ts). Moshi keeps its sidebar: worktrees appear inside a machine's
// directory folders, and the per-repository settings are Moshi's own, never read from orca.yaml.

import { MOSHI_HOME_RELATIVE } from "./moshi-paths";
import { stripAttachmentContextBlock } from "./attachments";

/** The window's only: they run git on hosts (never in the phone's registry). */
export const worktreeChannels = {
  /** A host's worktrees for the sidebar: WorktreeOverviewInput → WorktreeOverview. */
  overview: "worktrees:overview",
  /** A repository's shared directories and setup script: { hostId, repo } or { hostId, directory }. */
  settingsGet: "worktrees:settings-get",
  settingsSave: "worktrees:settings-save",
  /** Open a local worktree path in Finder, Terminal, VS Code, Cursor, or Antigravity. */
  openIn: "worktrees:open-in",
  /** Detect available external apps on this machine for the Open In submenu. */
  openInApps: "worktrees:open-in-apps",
} as const;

export type WorktreeOpenInTarget = "finder" | "terminal" | "vscode" | "cursor" | "antigravity";

export interface WorktreeOpenInInput {
  hostId: string;
  path: string;
  target: WorktreeOpenInTarget;
}

export interface WorktreeOpenInResult {
  ok: boolean;
  error?: string;
}

export interface WorktreeOpenInAppInfo {
  id: WorktreeOpenInTarget;
  label: string;
  labelZh: string;
  available: boolean;
}

/** Legacy MoshiHub workflow statuses (mapped cleanly onto Orca's customizable workspace statuses). */
export const worktreeWorkflowStatuses = ["none", "in_progress", "review", "follow_up", "done"] as const;
export type WorktreeWorkflowStatus = (typeof worktreeWorkflowStatuses)[number] | (string & {});

/** Orca-style customizable workspace status column definition. */
export type WorkspaceStatus = string;

export interface WorkspaceStatusDefinition {
  id: WorkspaceStatus;
  label: string;
  color?: WorkspaceStatusColorId;
  icon?: WorkspaceStatusIconId;
}

export const WORKSPACE_STATUS_COLOR_IDS = [
  "neutral",
  "blue",
  "sky",
  "violet",
  "amber",
  "emerald",
  "rose",
  "zinc",
  "conductor-progress",
  "conductor-review",
  "conductor-done",
] as const;
export type WorkspaceStatusColorId = (typeof WORKSPACE_STATUS_COLOR_IDS)[number];

export const WORKSPACE_STATUS_ICON_IDS = [
  "circle",
  "circle-dot",
  "circle-progress",
  "circle-dashed",
  "circle-ellipsis",
  "git-pull-request",
  "timer",
  "flag",
  "circle-alert",
  "circle-pause",
  "circle-play",
  "circle-check",
  "ban",
  "conductor-progress",
  "conductor-review",
  "conductor-done",
] as const;
export type WorkspaceStatusIconId = (typeof WORKSPACE_STATUS_ICON_IDS)[number];

export const DEFAULT_WORKSPACE_STATUS_ID: WorkspaceStatus = "in-progress";
export const DEFAULT_WORKSPACE_STATUS_COLOR_ID: WorkspaceStatusColorId = "neutral";
export const DEFAULT_WORKSPACE_STATUS_ICON_ID: WorkspaceStatusIconId = "circle-dot";
export const WORKSPACE_BOARD_COLUMN_WIDTH_DEFAULT = 308;
export const WORKSPACE_BOARD_COLUMN_WIDTH_MIN = 220;
export const WORKSPACE_BOARD_COLUMN_WIDTH_MAX = 520;
export const WORKSPACE_BOARD_COLUMN_WIDTH_STEP = 20;

export const DEFAULT_STATUS_VISUALS: Readonly<Record<string, { color: WorkspaceStatusColorId; icon: WorkspaceStatusIconId }>> = {
  todo: { color: "neutral", icon: "circle" },
  "in-progress": { color: "conductor-progress", icon: "conductor-progress" },
  "in-review": { color: "conductor-review", icon: "conductor-review" },
  completed: { color: "conductor-done", icon: "conductor-done" },
};

export const DEFAULT_WORKSPACE_STATUSES: readonly WorkspaceStatusDefinition[] = [
  { id: "todo", label: "Todo", color: "neutral", icon: "circle" },
  { id: "in-progress", label: "In progress", color: "conductor-progress", icon: "conductor-progress" },
  { id: "in-review", label: "In review", color: "conductor-review", icon: "conductor-review" },
  { id: "completed", label: "Done", color: "conductor-done", icon: "conductor-done" },
] as const;

export const LEGACY_WORKTREE_STATUS_MAP: Readonly<Record<string, WorkspaceStatus>> = {
  in_progress: "in-progress",
  review: "in-review",
  follow_up: "todo",
  done: "completed",
};

export type WorkspaceBoardSortBy = "recent" | "manual" | "name";

/** Sidebar presentation, independent of the Workspace Board's filters. Omitted fields use defaults. */
export interface SidebarViewSettings {
  hostIds?: string[];
  repoKeys?: string[];
  groupBy?: "project" | "status" | "none";
  sortBy?: "manual" | "recent" | "name";
  directoryPathDepth?: "auto" | 1 | 2 | 3;
  /** Whether to show the host badge (e.g. `☁ host`) on project headers (default false). */
  showHost?: boolean;
  hideWorktrees?: boolean;
  hideMainCheckout?: boolean;
  hideHiddenWorktreesSection?: boolean;
  hideSleeping?: boolean;
  hideDetachedHead?: boolean;
  hideInactiveDays?: 3 | 7 | 14 | 30;
  hideEmptyWorktreesDays?: 3 | 7 | 14 | 30;
}

export type WorkspaceBoardDirectoryDepth = 0 | 1 | 2 | 3;

export interface WorkspaceBoardDisplaySettings {
  /** Folder path depth shown on board cards: 0 (default, worktree only) | 1 | 2 | 3. */
  directoryPathDepth?: WorkspaceBoardDirectoryDepth;
  /** Whether to show the worktree's initial summary inline on cards (default false; hover popover always available). */
  showSummary?: boolean;
  /** Whether to show the host badge on all cards, including local host (default false: remote only). */
  showHost?: boolean;
}

export interface WorkspaceBoardFilters {
  hideSleeping?: boolean;
  hideMainCheckout?: boolean;
  hideDetachedHead?: boolean;
  showAllWorkspaces?: boolean;
  repoKeys?: string[];
  hostIds?: string[];
}

export const MAX_WORKSPACE_STATUSES = 24;
const MAX_STATUS_LABEL_LENGTH = 32;
const RESERVED_WORKSPACE_STATUS_IDS = new Set(["none"]);

export function cloneDefaultWorkspaceStatuses(): WorkspaceStatusDefinition[] {
  return DEFAULT_WORKSPACE_STATUSES.map((status) => ({ ...status }));
}

function slugWorkspaceStatusLabel(label: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return !slug || RESERVED_WORKSPACE_STATUS_IDS.has(slug) ? "status" : slug;
}

function sanitizeWorkspaceStatusLabel(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim().replace(/\s+/gu, " ");
  if (!trimmed) return fallback;
  return [...trimmed].slice(0, MAX_STATUS_LABEL_LENGTH).join("");
}

function sanitizeWorkspaceStatusId(value: unknown, fallbackLabel: string): WorkspaceStatus {
  if (typeof value !== "string") return slugWorkspaceStatusLabel(fallbackLabel);
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return slugWorkspaceStatusLabel(fallbackLabel);
  const cleaned = trimmed.replace(/[^a-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "");
  return !cleaned || RESERVED_WORKSPACE_STATUS_IDS.has(cleaned) ? "status" : cleaned;
}

export function makeWorkspaceStatusId(
  label: string,
  existingStatuses: readonly WorkspaceStatusDefinition[],
): WorkspaceStatus {
  const base = slugWorkspaceStatusLabel(label);
  const existingIds = new Set(existingStatuses.map((status) => status.id));
  if (!existingIds.has(base) && !RESERVED_WORKSPACE_STATUS_IDS.has(base)) return base;
  for (let index = 2; index < 100; index += 1) {
    const candidate = `${base}-${index}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `status-${Date.now().toString(36)}`;
}

export function normalizeWorkspaceStatuses(value: unknown): WorkspaceStatusDefinition[] {
  if (!Array.isArray(value)) return cloneDefaultWorkspaceStatuses();
  const statuses: WorkspaceStatusDefinition[] = [];
  const usedIds = new Set<string>();
  for (const rawStatus of value) {
    if (!rawStatus || typeof rawStatus !== "object" || Array.isArray(rawStatus)) continue;
    const raw = rawStatus as Record<string, unknown>;
    const fallbackLabel = `Status ${statuses.length + 1}`;
    const label = sanitizeWorkspaceStatusLabel(raw.label, fallbackLabel);
    let id = sanitizeWorkspaceStatusId(raw.id, label);
    if (usedIds.has(id)) id = makeWorkspaceStatusId(label, statuses);
    usedIds.add(id);
    const defaultVisual = DEFAULT_STATUS_VISUALS[id];
    const color: WorkspaceStatusColorId = typeof raw.color === "string"
      && (WORKSPACE_STATUS_COLOR_IDS as readonly string[]).includes(raw.color)
      ? raw.color as WorkspaceStatusColorId
      : (defaultVisual?.color ?? WORKSPACE_STATUS_COLOR_IDS[statuses.length % WORKSPACE_STATUS_COLOR_IDS.length]);
    const icon: WorkspaceStatusIconId = typeof raw.icon === "string"
      && (WORKSPACE_STATUS_ICON_IDS as readonly string[]).includes(raw.icon)
      ? raw.icon as WorkspaceStatusIconId
      : (defaultVisual?.icon ?? DEFAULT_WORKSPACE_STATUS_ICON_ID);
    statuses.push({ id, label, color, icon });
    if (statuses.length >= MAX_WORKSPACE_STATUSES) break;
  }
  return statuses.length > 0 ? statuses : cloneDefaultWorkspaceStatuses();
}

export function clampWorkspaceBoardColumnWidth(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return WORKSPACE_BOARD_COLUMN_WIDTH_DEFAULT;
  return Math.min(WORKSPACE_BOARD_COLUMN_WIDTH_MAX, Math.max(WORKSPACE_BOARD_COLUMN_WIDTH_MIN, Math.round(value)));
}

export function withDefaultWorkspaceStatuses(
  statuses: readonly WorkspaceStatusDefinition[] | undefined,
): readonly WorkspaceStatusDefinition[] {
  return statuses && statuses.length > 0 ? statuses : DEFAULT_WORKSPACE_STATUSES;
}

export function getDefaultWorkspaceStatusId(statuses: readonly WorkspaceStatusDefinition[]): WorkspaceStatus {
  return statuses.some((status) => status.id === DEFAULT_WORKSPACE_STATUS_ID)
    ? DEFAULT_WORKSPACE_STATUS_ID
    : (statuses[0]?.id ?? DEFAULT_WORKSPACE_STATUS_ID);
}

/** Maps a stored status (including legacy MoshiHub keys) onto an active status definition, or the default status. */
export function resolveWorkspaceStatusId(
  stored: string | undefined,
  statuses: readonly WorkspaceStatusDefinition[],
): WorkspaceStatus {
  const effective = withDefaultWorkspaceStatuses(statuses);
  if (stored && stored !== "none") {
    if (effective.some((status) => status.id === stored)) return stored;
    const mapped = LEGACY_WORKTREE_STATUS_MAP[stored];
    if (mapped && effective.some((status) => status.id === mapped)) return mapped;
  }
  return getDefaultWorkspaceStatusId(effective);
}

/** Custom display metadata for a worktree row (alias, notes, and one-time initial chat summary). */
export interface WorktreeDetails {
  title?: string;
  notes?: string;
  initialSummary?: string;
}

const MAX_INITIAL_SUMMARY_CHARS = 120;
const STAGED_IMAGE_PATH_PATTERN = /(?:['"]?(?:\/[^\s'"]*moshi-hub-images[^\s'"]*|\/[^\s'"]+\.(?:png|jpe?g|gif|webp))['"]?)/giu;

/** Builds a concise one-time summary from the initial chat prompt (local rule-based, zero network). */
export function summarizeInitialPrompt(prompt?: string, fallback?: string): string | undefined {
  const clean = (raw?: string): string => stripAttachmentContextBlock(raw ?? "")
    .replace(STAGED_IMAGE_PATH_PATTERN, " ")
    .replace(/\r\n?/gu, "\n")
    .replace(/\s+/gu, " ")
    .trim();
  const text = clean(prompt) || clean(fallback);
  if (!text) return undefined;
  const chars = [...text];
  if (chars.length <= MAX_INITIAL_SUMMARY_CHARS) return text;
  // Prefer a natural first-sentence cutoff between 20 and 120 chars.
  const head = chars.slice(0, MAX_INITIAL_SUMMARY_CHARS).join("");
  const match = head.match(/^.{20,}?[。！？]|^.{20,}?[.!?](?=\s|$)/u);
  if (match) return match[0].trim();
  return `${chars.slice(0, MAX_INITIAL_SUMMARY_CHARS - 1).join("").trimEnd()}…`;
}

/** Where the new-session page puts the worktrees it makes, on every host. */
export const MOSHI_WORKTREE_ROOT = `~/${MOSHI_HOME_RELATIVE.worktrees}`;
/** A branch derived from a task name starts with this, like the default `moshi/<id>`. */
export const WORKTREE_BRANCH_PREFIX = "moshi/";

export interface WorktreeOverviewInput {
  hostId: string;
  /** Directories the sidebar shows or its sessions and chats are in (absolute, or `~/…`). */
  directories: string[];
  /** Worktrees made outside Moshi the user chose to show (显示). */
  shown?: string[];
  /** Read again even when a recent answer is cached (after a change Moshi made). */
  force?: boolean;
}

export interface WorktreeStatus {
  /** Uncommitted changes, untracked files included. */
  dirty: boolean;
  upstream?: string;
  ahead?: number;
  behind?: number;
}

export interface WorktreeEntry {
  /** As `git worktree list` gives it. */
  path: string;
  /** The repository's main checkout (for a bare repository, its git directory). */
  main: boolean;
  /** Short branch name; absent on a detached HEAD. */
  branch?: string;
  head?: string;
  bare: boolean;
  locked: boolean;
  /** git's record points at a directory that is gone. */
  prunable: boolean;
  /** Under ~/.moshi/worktrees on the host: one Moshi made. */
  moshi: boolean;
  /** Read only for the worktrees the sidebar can show (main, Moshi's, shown, or holding a directory asked about). */
  status?: WorktreeStatus;
  /** Millisecond epoch timestamp of latest on-disk/git activity (worktree dir & git admin files). */
  activityAt?: number;
}

export interface WorktreeRepoOverview {
  /** The main checkout's path: the repository's identity in the sidebar and in its settings. */
  path: string;
  worktrees: WorktreeEntry[];
}

export interface WorktreeOverview {
  hostId: string;
  /**
   * For each directory asked about that is inside a worktree: its repository (main path), the
   * worktree's top level, and `top` when the directory is that top level (symlinks resolved).
   */
  directories: Record<string, { repo: string; worktree: string; top?: true }>;
  repos: WorktreeRepoOverview[];
  checkedAt: number;
  /** Why nothing could be read, in plain Chinese. */
  error?: string;
}

/** How a repository starts new sessions by default: follow the global toggle, always a new worktree, or directly in the checkout. */
export type WorktreeLaunchMode = "inherit" | "worktree" | "direct";

/** Default gitignored dependency directories auto-shared from the main checkout when not explicitly configured. */
export const DEFAULT_WORKTREE_SHARED_DIRECTORIES = ["node_modules"] as const;

/** A repository's worktree settings, by host and main checkout path. */
export interface WorktreeRepoSettings {
  hostId: string;
  repo: string;
  /** Gitignored directories of the main checkout linked into each new worktree (repository-relative). */
  sharedDirectories: string[];
  /**
   * When true, skip automatic sharing of default dependency directories (such as `node_modules`)
   * when `sharedDirectories` is empty.
   */
  disableAutoSharedDefaults?: true;
  /** Runs in each new worktree's terminal before its Agent starts. */
  setupScript?: string;
  /** Per-repository launch mode override; absent or "inherit" follows the global setting. */
  launchMode?: WorktreeLaunchMode;
  /**
   * Saved while the host record reached another machine (its address, port or account changed
   * since): not used for new worktrees until the user saves them again.
   */
  needsConfirmation?: true;
  /**
   * Which machine the host reached when these were read (a digest of its address, port and
   * account): a save sends it back, and is refused once the host reaches another machine.
   */
  machine?: string;
}

/** Whether new sessions in a repository should default to a new worktree. */
export function resolveWorktreeLaunchMode(globalEnabled: boolean, repoLaunchMode?: WorktreeLaunchMode): boolean {
  if (repoLaunchMode === "worktree") return true;
  if (repoLaunchMode === "direct") return false;
  return globalEnabled;
}

/** What worktrees:settings-save answers. */
export interface WorktreeSettingsSaveResult {
  ok: boolean;
  /** Saved; or, refused, the settings as they stand for the machine the host reaches now. */
  settings: WorktreeRepoSettings;
  /** The host reaches another machine than the one the dialog was loaded for: nothing was saved. */
  machineChanged?: true;
}

export const MAX_SHARED_DIRECTORIES = 50;
/** Orca's limit for a script field. */
export const MAX_SETUP_SCRIPT = 64 * 1024;
const MAX_TASK_SLUG = 48;
const MAX_BRANCH = 200;

/** Orca's sanitizeNameSegment: letters and digits of any language, `.`, `_` and `-`; any other run becomes one `-`. */
function sanitizeSegment(input: string): string {
  return input
    .trim()
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/\.{2,}/gu, ".")
    .replace(/^[.-]+|[.-]+$/gu, "")
    .replace(/\.lock$/u, "");
}

function trimSlug(text: string, limit: number): string {
  return [...text].slice(0, limit).join("").replace(/[-._]+$/u, "");
}

/**
 * The branch a task name gives (Orca's sanitizeWorktreeBranchName under Moshi's prefix): each
 * `/`-separated part made safe, empty parts dropped. Undefined when nothing usable is left.
 */
export function branchFromTask(task: string): string | undefined {
  const parts = task.split("/").map(sanitizeSegment).filter(Boolean);
  const slug = trimSlug(parts.join("/"), MAX_TASK_SLUG).replace(/\/+$/u, "");
  if (!slug) return undefined;
  const branch = `${WORKTREE_BRANCH_PREFIX}${slug}`;
  return checkBranchName(branch) ? undefined : branch;
}

/** The worktree folder's last part for a task name (Orca's sanitizeWorktreeName): one safe segment. */
export function worktreeLeafFromTask(task: string): string | undefined {
  const leaf = trimSlug(sanitizeSegment(task.replace(/[\\/]+/gu, "-")), MAX_TASK_SLUG);
  return leaf && leaf !== "." && leaf !== ".." ? leaf : undefined;
}

/** Why git would refuse a branch name (`git check-ref-format --branch`'s rules), or undefined. */
export function checkBranchName(name: string): string | undefined {
  if (!name) return "分支名不能为空";
  if (name.length > MAX_BRANCH) return `分支名太长（上限 ${MAX_BRANCH} 个字）`;
  if (/[\u0000- \u007f~^:?*[\\]/u.test(name)) return "分支名不能含空格或 ~ ^ : ? * [ \\";
  if (name.startsWith("-")) return "分支名不能以 - 开头";
  if (name.startsWith("/") || name.endsWith("/") || name.includes("//")) return "分支名的 / 用法不对";
  if (name.endsWith(".") || name.includes("..") || name.includes("@{") || name === "@") return "分支名不能含 .. 或 @{，也不能以 . 结尾";
  if (name.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"))) return "分支名的每一段不能以 . 开头或以 .lock 结尾";
  return undefined;
}

/**
 * A shared directory as Orca's shared paths take it: relative to the main checkout, `\` as `/`, no
 * leading `./` or trailing `/`; absolute paths, empty, `.` or `..` parts and any `.git` part refused.
 */
export function normalizeSharedDirectory(path: string): string | undefined {
  if (typeof path !== "string" || path.length > 500 || /[\u0000-\u001f\u007f]/u.test(path)) return undefined;
  const text = path.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "").replace(/\/+$/u, "");
  if (!text || text.startsWith("/") || /^[A-Za-z]:/u.test(text)) return undefined;
  const parts = text.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) return undefined;
  return text;
}

/** The settings as they may be kept: shared directories normalized, each once, and a bounded script. */
export function sanitizeWorktreeRepoSettings(value: unknown): Omit<WorktreeRepoSettings, "hostId" | "repo"> {
  const record = typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const seen = new Set<string>();
  const sharedDirectories: string[] = [];
  for (const entry of Array.isArray(record.sharedDirectories) ? record.sharedDirectories : []) {
    const clean = typeof entry === "string" ? normalizeSharedDirectory(entry) : undefined;
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    sharedDirectories.push(clean);
    if (sharedDirectories.length >= MAX_SHARED_DIRECTORIES) break;
  }
  const script = typeof record.setupScript === "string" ? record.setupScript.replace(/\r\n?/gu, "\n") : "";
  if (script.includes("\u0000")) throw new Error("设置脚本不能含 NUL 字符");
  if (new TextEncoder().encode(script).length > MAX_SETUP_SCRIPT) throw new Error("设置脚本太长（上限 64 KB）");
  const launchMode: WorktreeLaunchMode | undefined = record.launchMode === "worktree" || record.launchMode === "direct" ? record.launchMode : undefined;
  const disableAutoSharedDefaults: true | undefined = record.disableAutoSharedDefaults === true ? true : undefined;
  return {
    sharedDirectories,
    ...(disableAutoSharedDefaults ? { disableAutoSharedDefaults } : {}),
    ...(script.trim() ? { setupScript: script } : {}),
    ...(launchMode ? { launchMode } : {}),
  };
}
