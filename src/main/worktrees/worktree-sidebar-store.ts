import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { SidebarProjectDirectory, SidebarProjectsState } from "../../shared/contracts";
import {
  clampWorkspaceBoardColumnWidth,
  DEFAULT_WORKSPACE_STATUSES,
  normalizeWorkspaceStatuses,
  worktreeWorkflowStatuses,
  type SidebarViewSettings,
  type WorkspaceBoardDisplaySettings,
  type WorkspaceBoardFilters,
  type WorkspaceBoardSortBy,
  type WorkspaceStatusDefinition,
  type WorktreeDetails,
  type WorktreeWorkflowStatus,
} from "../../shared/worktrees";

const STORE_VERSION = 1;
const MAX_ENTRIES = 1_000;
const MAX_ID_LENGTH = 200;
const MAX_PATH_LENGTH = 4_096;
const MAX_TITLE_LENGTH = 120;
const MAX_NOTES_LENGTH = 2_000;
const MAX_INITIAL_SUMMARY_LENGTH = 300;
const BUILTIN_VALID_STATUSES = new Set<string>([
  ...worktreeWorkflowStatuses,
  ...DEFAULT_WORKSPACE_STATUSES.map((status) => status.id),
]);
const VALID_BOARD_SORT_MODES = new Set<string>(["recent", "manual", "name"]);

export type WorktreeSidebarMetadata = Pick<
  SidebarProjectsState,
  | "pinnedWorktrees"
  | "sleepingWorktrees"
  | "unreadWorktrees"
  | "mutedWorktrees"
  | "hiddenProjects"
  | "worktreeStatuses"
  | "workspaceStatuses"
  | "worktreeManualOrders"
  | "workspaceBoardColumnWidth"
  | "workspaceBoardSortBy"
  | "workspaceBoardFilters"
  | "workspaceBoardKeys"
  | "workspaceBoardDisplay"
  | "sidebarViewSettings"
  | "worktreeDetails"
  | "worktreeParents"
  | "worktreeGroups"
>;

interface PersistedWorktreeSidebarMetadata extends WorktreeSidebarMetadata {
  version: typeof STORE_VERSION;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function cleanText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.length > limit || /[\0\r\n]/u.test(text)) return undefined;
  return text;
}

function cleanMultilineText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\r\n?/gu, "\n").trim();
  if (!text || text.length > limit || text.includes("\0")) return undefined;
  return text;
}

function cleanDirectory(value: unknown): string | undefined {
  const text = cleanText(value, MAX_PATH_LENGTH);
  if (!text || !(text.startsWith("/") || text === "~" || text.startsWith("~/"))) return undefined;
  return text.length > 1 ? text.replace(/\/+$/u, "") || "/" : text;
}

function cleanKey(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ID_LENGTH + MAX_PATH_LENGTH + 20) return undefined;
  if (/[\r\n]/u.test(value)) return undefined;
  return value;
}

function keyHost(key: string): string {
  const sep = key.indexOf("\u0000");
  return sep === -1 ? key : key.slice(0, sep);
}

function sanitizeDirectoryList(list: unknown): SidebarProjectDirectory[] {
  const out: SidebarProjectDirectory[] = [];
  const seen = new Set<string>();
  for (const entry of Array.isArray(list) ? list : []) {
    if (!isRecord(entry)) continue;
    const hostId = cleanText(entry.hostId, MAX_ID_LENGTH);
    const dir = cleanDirectory(entry.path);
    if (!hostId || !dir) continue;
    const id = `${hostId}\u0000${dir}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ hostId, path: dir });
    if (out.length >= MAX_ENTRIES) break;
  }
  return out;
}

function sanitizeKeyList(list: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of Array.isArray(list) ? list : []) {
    const key = cleanKey(entry);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= MAX_ENTRIES) break;
  }
  return out;
}

function hasCycle(parents: Readonly<Record<string, string>>, child: string, parent: string): boolean {
  let cursor: string | undefined = parent;
  const visited = new Set<string>([child]);
  while (cursor) {
    if (visited.has(cursor)) return true;
    visited.add(cursor);
    cursor = parents[cursor];
  }
  return false;
}

export function sanitizeSidebarViewSettings(value: unknown): SidebarViewSettings | undefined {
  if (!isRecord(value)) return undefined;
  const result: SidebarViewSettings = {};
  const hostIds = sanitizeKeyList(value.hostIds).filter((id) => !id.includes("\0") && id.length <= MAX_ID_LENGTH);
  const repoKeys = sanitizeKeyList(value.repoKeys).filter((key) => {
    const parts = key.split("\0");
    return parts.length === 2 && Boolean(cleanText(parts[0], MAX_ID_LENGTH)) && (parts[1] === "" || Boolean(cleanDirectory(parts[1])));
  });
  if (hostIds.length) result.hostIds = hostIds;
  if (repoKeys.length) result.repoKeys = repoKeys;
  if (value.groupBy === "status" || value.groupBy === "none") result.groupBy = value.groupBy;
  if (value.sortBy === "manual" || value.sortBy === "name") result.sortBy = value.sortBy;
  if (value.directoryPathDepth === "auto" || value.directoryPathDepth === 2 || value.directoryPathDepth === 3) result.directoryPathDepth = value.directoryPathDepth;
  for (const key of ["showHost", "hideWorktrees", "hideMainCheckout", "hideHiddenWorktreesSection", "hideSleeping", "hideDetachedHead"] as const) {
    if (value[key] === true) result[key] = true;
  }
  if (value.hideInactiveDays === 3 || value.hideInactiveDays === 7 || value.hideInactiveDays === 14 || value.hideInactiveDays === 30) result.hideInactiveDays = value.hideInactiveDays;
  if (value.hideEmptyWorktreesDays === 3 || value.hideEmptyWorktreesDays === 7 || value.hideEmptyWorktreesDays === 14 || value.hideEmptyWorktreesDays === 30) result.hideEmptyWorktreesDays = value.hideEmptyWorktreesDays;
  return Object.keys(result).length ? result : undefined;
}

export function sanitizeWorktreeSidebarMetadata(value: unknown): WorktreeSidebarMetadata {
  const record = isRecord(value) ? value : {};
  const sidebarViewSettings = sanitizeSidebarViewSettings(record.sidebarViewSettings);
  const pinnedWorktrees = sanitizeDirectoryList(record.pinnedWorktrees);
  const sleepingWorktrees = sanitizeKeyList(record.sleepingWorktrees);
  const unreadWorktrees = sanitizeKeyList(record.unreadWorktrees);
  const mutedWorktrees = sanitizeKeyList(record.mutedWorktrees);
  const hiddenProjects = sanitizeDirectoryList(record.hiddenProjects);

  let workspaceStatuses: WorkspaceStatusDefinition[] | undefined;
  if (Array.isArray(record.workspaceStatuses) && record.workspaceStatuses.length > 0) {
    workspaceStatuses = normalizeWorkspaceStatuses(record.workspaceStatuses);
  }
  const validStatuses = new Set<string>(BUILTIN_VALID_STATUSES);
  if (workspaceStatuses) {
    for (const status of workspaceStatuses) validStatuses.add(status.id);
  }

  const worktreeStatuses: Record<string, WorktreeWorkflowStatus> = {};
  if (isRecord(record.worktreeStatuses)) {
    let count = 0;
    for (const [key, status] of Object.entries(record.worktreeStatuses)) {
      const k = cleanKey(key);
      if (!k || typeof status !== "string" || !validStatuses.has(status) || status === "none") continue;
      worktreeStatuses[k] = status as WorktreeWorkflowStatus;
      if (++count >= MAX_ENTRIES) break;
    }
  }

  const worktreeManualOrders: Record<string, number> = {};
  if (isRecord(record.worktreeManualOrders)) {
    let count = 0;
    for (const [key, order] of Object.entries(record.worktreeManualOrders)) {
      const k = cleanKey(key);
      if (!k || typeof order !== "number" || !Number.isFinite(order)) continue;
      worktreeManualOrders[k] = order;
      if (++count >= MAX_ENTRIES) break;
    }
  }

  const workspaceBoardColumnWidth = typeof record.workspaceBoardColumnWidth === "number" && Number.isFinite(record.workspaceBoardColumnWidth)
    ? clampWorkspaceBoardColumnWidth(record.workspaceBoardColumnWidth)
    : undefined;

  const workspaceBoardSortBy: WorkspaceBoardSortBy | undefined = typeof record.workspaceBoardSortBy === "string"
    && VALID_BOARD_SORT_MODES.has(record.workspaceBoardSortBy)
    ? record.workspaceBoardSortBy as WorkspaceBoardSortBy
    : undefined;

  let workspaceBoardFilters: WorkspaceBoardFilters | undefined;
  if (isRecord(record.workspaceBoardFilters)) {
    const rawFilters = record.workspaceBoardFilters;
    const hideSleeping = rawFilters.hideSleeping === true ? true : undefined;
    const hideMainCheckout = rawFilters.hideMainCheckout === true ? true : undefined;
    const hideDetachedHead = rawFilters.hideDetachedHead === true ? true : undefined;
    const showAllWorkspaces = rawFilters.showAllWorkspaces === true ? true : undefined;
    const repoKeys = sanitizeKeyList(rawFilters.repoKeys);
    const hostIds = sanitizeKeyList(rawFilters.hostIds);
    if (hideSleeping || hideMainCheckout || hideDetachedHead || showAllWorkspaces || repoKeys.length || hostIds.length) {
      workspaceBoardFilters = {
        ...(hideSleeping ? { hideSleeping } : {}),
        ...(hideMainCheckout ? { hideMainCheckout } : {}),
        ...(hideDetachedHead ? { hideDetachedHead } : {}),
        ...(showAllWorkspaces ? { showAllWorkspaces } : {}),
        ...(repoKeys.length ? { repoKeys } : {}),
        ...(hostIds.length ? { hostIds } : {}),
      };
    }
  }

  const workspaceBoardKeys = sanitizeKeyList(record.workspaceBoardKeys);

  let workspaceBoardDisplay: WorkspaceBoardDisplaySettings | undefined;
  if (isRecord(record.workspaceBoardDisplay)) {
    const rawDisplay = record.workspaceBoardDisplay;
    const directoryPathDepth = rawDisplay.directoryPathDepth === 1
      || rawDisplay.directoryPathDepth === 2
      || rawDisplay.directoryPathDepth === 3
      ? rawDisplay.directoryPathDepth
      : undefined;
    const showSummary = rawDisplay.showSummary === true ? true : undefined;
    const showHost = rawDisplay.showHost === true ? true : undefined;
    if (directoryPathDepth || showSummary || showHost) {
      workspaceBoardDisplay = {
        ...(directoryPathDepth ? { directoryPathDepth } : {}),
        ...(showSummary ? { showSummary } : {}),
        ...(showHost ? { showHost } : {}),
      };
    }
  }

  const worktreeDetails: Record<string, WorktreeDetails> = {};
  if (isRecord(record.worktreeDetails)) {
    let count = 0;
    for (const [key, entry] of Object.entries(record.worktreeDetails)) {
      const k = cleanKey(key);
      if (!k || !isRecord(entry)) continue;
      const title = cleanText(entry.title, MAX_TITLE_LENGTH);
      const notes = cleanMultilineText(entry.notes, MAX_NOTES_LENGTH);
      const initialSummary = cleanText(entry.initialSummary, MAX_INITIAL_SUMMARY_LENGTH);
      if (!title && !notes && !initialSummary) continue;
      worktreeDetails[k] = {
        ...(title ? { title } : {}),
        ...(notes ? { notes } : {}),
        ...(initialSummary ? { initialSummary } : {}),
      };
      if (++count >= MAX_ENTRIES) break;
    }
  }

  const worktreeParents: Record<string, string> = {};
  if (isRecord(record.worktreeParents)) {
    let count = 0;
    for (const [childKey, parentKey] of Object.entries(record.worktreeParents)) {
      const child = cleanKey(childKey);
      const parent = cleanKey(parentKey);
      if (!child || !parent || child === parent || hasCycle(worktreeParents, child, parent)) continue;
      worktreeParents[child] = parent;
      if (++count >= MAX_ENTRIES) break;
    }
  }

  const worktreeGroups: Record<string, string> = {};
  if (isRecord(record.worktreeGroups)) {
    let count = 0;
    for (const [repoKey, folderId] of Object.entries(record.worktreeGroups)) {
      const key = cleanKey(repoKey);
      const folder = cleanText(folderId, MAX_ID_LENGTH);
      if (!key || !folder) continue;
      worktreeGroups[key] = folder;
      if (++count >= MAX_ENTRIES) break;
    }
  }

  return {
    ...(pinnedWorktrees.length ? { pinnedWorktrees } : {}),
    ...(sleepingWorktrees.length ? { sleepingWorktrees } : {}),
    ...(unreadWorktrees.length ? { unreadWorktrees } : {}),
    ...(mutedWorktrees.length ? { mutedWorktrees } : {}),
    ...(hiddenProjects.length ? { hiddenProjects } : {}),
    ...(Object.keys(worktreeStatuses).length ? { worktreeStatuses } : {}),
    ...(workspaceStatuses ? { workspaceStatuses } : {}),
    ...(Object.keys(worktreeManualOrders).length ? { worktreeManualOrders } : {}),
    ...(workspaceBoardColumnWidth !== undefined ? { workspaceBoardColumnWidth } : {}),
    ...(workspaceBoardSortBy ? { workspaceBoardSortBy } : {}),
    ...(workspaceBoardFilters ? { workspaceBoardFilters } : {}),
    ...(workspaceBoardKeys.length ? { workspaceBoardKeys } : {}),
    ...(workspaceBoardDisplay ? { workspaceBoardDisplay } : {}),
    ...(sidebarViewSettings ? { sidebarViewSettings } : {}),
    ...(Object.keys(worktreeDetails).length ? { worktreeDetails } : {}),
    ...(Object.keys(worktreeParents).length ? { worktreeParents } : {}),
    ...(Object.keys(worktreeGroups).length ? { worktreeGroups } : {}),
  };
}

export function mergeSidebarProjects(base: SidebarProjectsState, metadata: WorktreeSidebarMetadata): SidebarProjectsState {
  return {
    ...base,
    ...metadata,
  };
}

/**
 * Persists worktree lifecycle & organization metadata next to sidebar-projects.json so all
 * SidebarProjectsState fields survive restarts without altering SidebarProjectStore.
 */
export class WorktreeSidebarStore {
  readonly filePath: string;
  private state: WorktreeSidebarMetadata | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: { dataDirectory: string; fileName?: string }) {
    this.filePath = path.join(options.dataDirectory, options.fileName ?? "worktree-sidebar-state.json");
  }

  get(): Promise<WorktreeSidebarMetadata> {
    return this.exclusive(async () => {
      await this.ensureLoaded();
      return structuredClone(this.state!);
    });
  }

  save(value: unknown): Promise<WorktreeSidebarMetadata> {
    const clean = sanitizeWorktreeSidebarMetadata(value);
    return this.exclusive(async () => {
      await this.ensureLoaded();
      await this.persist(clean);
      this.state = clean;
      return structuredClone(clean);
    });
  }

  removeHost(hostId: string): Promise<void> {
    return this.exclusive(async () => {
      await this.ensureLoaded();
      const current = this.state!;
      const filterRecord = <T,>(record: Record<string, T> | undefined): Record<string, T> | undefined => {
        if (!record) return undefined;
        const kept = Object.fromEntries(Object.entries(record).filter(([key]) => keyHost(key) !== hostId));
        return Object.keys(kept).length ? kept : undefined;
      };
      const next = sanitizeWorktreeSidebarMetadata({
        pinnedWorktrees: (current.pinnedWorktrees ?? []).filter((entry) => entry.hostId !== hostId),
        sleepingWorktrees: (current.sleepingWorktrees ?? []).filter((key) => keyHost(key) !== hostId),
        unreadWorktrees: (current.unreadWorktrees ?? []).filter((key) => keyHost(key) !== hostId),
        mutedWorktrees: (current.mutedWorktrees ?? []).filter((key) => keyHost(key) !== hostId),
        hiddenProjects: (current.hiddenProjects ?? []).filter((entry) => entry.hostId !== hostId),
        worktreeStatuses: filterRecord(current.worktreeStatuses),
        workspaceStatuses: current.workspaceStatuses,
        worktreeManualOrders: filterRecord(current.worktreeManualOrders),
        workspaceBoardColumnWidth: current.workspaceBoardColumnWidth,
        workspaceBoardSortBy: current.workspaceBoardSortBy,
        workspaceBoardFilters: current.workspaceBoardFilters
          ? {
              ...current.workspaceBoardFilters,
              ...(current.workspaceBoardFilters.hostIds
                ? { hostIds: current.workspaceBoardFilters.hostIds.filter((id) => id !== hostId) }
                : {}),
              ...(current.workspaceBoardFilters.repoKeys
                ? { repoKeys: current.workspaceBoardFilters.repoKeys.filter((key) => keyHost(key) !== hostId) }
                : {}),
            }
          : undefined,
        workspaceBoardKeys: (current.workspaceBoardKeys ?? []).filter((key) => keyHost(key) !== hostId),
        workspaceBoardDisplay: current.workspaceBoardDisplay,
        sidebarViewSettings: current.sidebarViewSettings ? {
          ...current.sidebarViewSettings,
          hostIds: current.sidebarViewSettings.hostIds?.filter((id) => id !== hostId),
          repoKeys: current.sidebarViewSettings.repoKeys?.filter((key) => keyHost(key) !== hostId),
        } : undefined,
        worktreeDetails: filterRecord(current.worktreeDetails),
        worktreeParents: current.worktreeParents
          ? Object.fromEntries(Object.entries(current.worktreeParents).filter(([child, parent]) => keyHost(child) !== hostId && keyHost(parent) !== hostId))
          : undefined,
        worktreeGroups: filterRecord(current.worktreeGroups),
      });
      if (JSON.stringify(next) === JSON.stringify(current)) return;
      await this.persist(next);
      this.state = next;
    });
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.state !== undefined) return;
    let contents: string;
    try {
      contents = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.state = {};
        return;
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(contents);
    } catch {
      parsed = undefined;
    }
    if (!isRecord(parsed) || parsed.version !== STORE_VERSION) {
      await fs.rename(this.filePath, `${this.filePath}.damaged`).catch(() => undefined);
      this.state = {};
      return;
    }
    this.state = sanitizeWorktreeSidebarMetadata(parsed);
  }

  private async persist(state: WorktreeSidebarMetadata): Promise<void> {
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const payload: PersistedWorktreeSidebarMetadata = { version: STORE_VERSION, ...state };
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(temporaryPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      await fs.rename(temporaryPath, this.filePath);
    } catch (error) {
      await fs.unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }
}
