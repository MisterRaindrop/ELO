import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { OrphanWorktree } from "../../shared/bot-contracts";
import type { AppSnapshot, SessionRecord } from "../../shared/contracts";
import { hostConnectionKey } from "../../shared/session-keeper";
import {
  hasWorktreeCleanupLock,
  needsWorktreeCleanupReview,
  type WorktreeCleanupCandidate,
  type WorktreeCleanupHostScan,
  type WorktreeCleanupRemoveInput,
  type WorktreeCleanupRemoveResult,
  type WorktreeCleanupScanInput,
} from "../../shared/worktree-cleanup";

interface ScanInput {
  hostId?: string;
  includeSizes?: boolean;
}

interface ProjectWorktree extends WorktreeCleanupCandidate {
  isMain?: boolean;
  sizeBytes?: number | null;
}

export interface MobileOrphanWorktree extends OrphanWorktree {
  hostId: string;
  realPath?: string;
  isMain?: boolean;
  dirtyCount?: number;
  unpushedCount?: number;
  sizeBytes?: number | null;
}

export interface MobileWorktreeCleanupDependencies {
  getSnapshot(): AppSnapshot;
  /** Use a fresh WorktreeCleanupService scan. Attach its sizes by candidate ID when requested. */
  scanProjectWorktrees(input: WorktreeCleanupScanInput & { includeSizes: boolean }): Promise<
    Omit<WorktreeCleanupHostScan, "candidates"> & { candidates: readonly ProjectWorktree[] }
  >;
  scanOrphanWorktrees?(input: ScanInput): Promise<readonly MobileOrphanWorktree[]>;
  removeProjectWorktree(input: WorktreeCleanupRemoveInput): Promise<WorktreeCleanupRemoveResult>;
}

interface Worktree {
  id: string;
  hostId: string;
  hostName: string;
  repoPath: string;
  repoName: string;
  path: string;
  branch: string;
  isMain: boolean;
  isOrphan: boolean;
  dirtyCount: number;
  unpushedCount: number;
  sizeBytes: number | null;
}

interface Evidence {
  worktree: Worktree;
  project?: ProjectWorktree;
  orphan?: MobileOrphanWorktree;
  scanError?: string;
}

interface RemoveResult {
  deleted: string[];
  failed: Array<{ path: string; error: string }>;
}

const MAX_REMOVE_ITEMS = 50;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isHostId = (value: unknown): value is string =>
  typeof value === "string" && Boolean(value.trim()) && value.length <= 500 && !/[\0\r\n]/u.test(value);
const isWorktreePath = (value: unknown): value is string =>
  typeof value === "string" && posix.isAbsolute(value) && value !== "/" && value.length <= 4_096 &&
  !/[\0\r\n]/u.test(value) && !value.split("/").includes("..");
const isOptionalBoolean = (value: unknown): boolean => value === undefined || typeof value === "boolean";
const worktreeKey = (hostId: string, path: string): string => `${hostId}\0${path}`;

function scanInput(value: unknown): ScanInput {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error("Invalid worktree cleanup scan request.");
  const { hostId, includeSizes } = value;
  if ((hostId !== undefined && !isHostId(hostId)) || !isOptionalBoolean(includeSizes)) {
    throw new Error("Invalid worktree cleanup scan request.");
  }
  return { hostId, includeSizes: includeSizes === true };
}

function samePath(left: string | undefined, right: string | undefined): boolean {
  return Boolean(left && right && posix.normalize(left).replace(/\/$/u, "") === posix.normalize(right).replace(/\/$/u, ""));
}

function isInside(path: string | undefined, root: string): boolean {
  if (!path || !posix.isAbsolute(path)) return false;
  const relative = posix.relative(root, path);
  return relative !== ".." && !relative.startsWith("../") && !posix.isAbsolute(relative);
}

function activeSessions({ worktree, project, orphan }: Evidence, snapshot: AppSnapshot): number {
  const host = snapshot.hosts.find(({ host }) => host.id === worktree.hostId);
  const sessions = new Set(project?.running.sessions.map(({ id }) => id));
  const roots = [worktree.path, project?.realPath, orphan?.realPath];
  const connection = host && hostConnectionKey(host.host);
  const live = (session: SessionRecord): boolean =>
    session.hostId === worktree.hostId && session.runtimeState !== "disconnected" && session.runtimeState !== "unavailable";
  for (const session of host?.sessions ?? []) {
    if (!live(session)) continue;
    const origin = session.worktree;
    if (roots.some((root) => root && (isInside(session.cwd, root) ||
      (origin && (!origin.connectionKey || origin.connectionKey === connection) && isInside(origin.path, root))))) {
      sessions.add(session.id);
    }
  }
  return sessions.size;
}

function assess(evidence: Evidence, snapshot: AppSnapshot) {
  const { worktree, project, orphan, scanError } = evidence;
  const activeSessionCount = activeSessions(evidence, snapshot);
  let blocked: string | undefined;
  if (worktree.isMain) blocked = "The main worktree cannot be deleted.";
  else if (activeSessionCount > 0) blocked = "The worktree has active sessions.";
  else if (scanError) blocked = scanError;
  else if (!snapshot.hosts.some(({ host, runtimeState }) => host.id === worktree.hostId &&
    runtimeState !== "offline" && runtimeState !== "disconnected")) blocked = "The worktree host is unavailable.";
  else if (project?.running.tmux.length || project?.flags.includes("unmanaged-tmux")) blocked = "The worktree has active tmux sessions.";
  else if (project && hasWorktreeCleanupLock(project)) blocked = "The cleanup service has locked this worktree against deletion.";
  else if (orphan && worktree.dirtyCount > 0) blocked = "The orphan worktree has uncommitted changes.";
  else if (!project) blocked = "The orphan could not be verified as a linked worktree.";
  else if (orphan && project && needsWorktreeCleanupReview({
    flags: project.flags.filter((flag) => flag !== "unpushed-commits"),
  })) blocked = "The orphan worktree has local data that requires desktop review.";

  const changes = [
    ...(worktree.dirtyCount > 0 ? ["uncommitted changes"] : []),
    ...(worktree.unpushedCount > 0 ? ["unpushed commits"] : []),
  ];
  const review = changes.length ? `The worktree has ${changes.join(" and ")}.`
    : project && needsWorktreeCleanupReview(project) ? "The worktree has local data that requires confirmation." : undefined;
  return { activeSessionCount, blocked, review };
}

export function createMobileWorktreeCleanupHandlers(deps: MobileWorktreeCleanupDependencies) {
  // A service scan replaces the host's previous deletion tokens.
  let pending = Promise.resolve();
  function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation);
    pending = result.then(() => undefined, () => undefined);
    return result;
  }

  async function collect(input: ScanInput): Promise<Map<string, Evidence>> {
    const hosts = deps.getSnapshot().hosts.filter(({ host }) => input.hostId === undefined || input.hostId === host.id);
    if (!hosts.length) return new Map();
    const orphans = await deps.scanOrphanWorktrees?.(input) ?? [];
    const results = await Promise.all(hosts.map(async ({ host }) => {
      const rows: Array<[string, Evidence]> = [];
      const hostOrphans = new Map(orphans
        .filter((row) => row.hostId === host.id && isWorktreePath(row.path))
        .map((row) => [row.path, row]));
      // Include Bot directories in the same Git scan for linked-worktree and session evidence.
      const projectScan = await deps.scanProjectWorktrees({
        hostId: host.id, includeSizes: input.includeSizes === true, directories: [...hostOrphans.keys()],
      });
      const projects = new Map(projectScan.candidates
        .filter((row) => row.hostId === host.id && isWorktreePath(row.path))
        .map((row) => [row.path, row]));
      for (const path of new Set([...projects.keys(), ...hostOrphans.keys()])) {
        const project = projects.get(path);
        const orphan = hostOrphans.get(path);
        const repoPath = project?.repo ?? orphan?.repo ?? "";
        const isMain = project?.isMain === true || orphan?.isMain === true ||
          samePath(path, project?.repo) || samePath(project?.realPath, project?.repo) ||
          samePath(path, orphan?.repo) || samePath(orphan?.realPath, orphan?.repo);
        const worktree: Worktree = {
          id: project?.id ?? createHash("sha256").update(worktreeKey(host.id, path)).digest("hex").slice(0, 32),
          hostId: host.id,
          hostName: host.displayName,
          repoPath,
          repoName: project?.repoName ?? posix.basename(repoPath).replace(/\.git$/u, ""),
          path,
          branch: project?.branch ?? orphan?.branch ?? "",
          isMain,
          isOrphan: orphan !== undefined,
          dirtyCount: Math.max(project?.git.changes ?? 0, orphan?.dirtyCount ?? 0, orphan?.dirty ? 1 : 0),
          unpushedCount: Math.max(project?.git.unpushed ?? 0, orphan?.unpushedCount ?? 0),
          sizeBytes: input.includeSizes ? project?.sizeBytes ?? orphan?.sizeBytes ?? null : null,
        };
        const scanError = projectScan.state === "ok" && projectScan.hostId === host.id
          ? undefined : projectScan.error ?? "The worktree scan could not be verified.";
        rows.push([worktreeKey(host.id, path), { worktree, project, orphan, scanError }]);
      }
      return rows;
    }));
    return new Map(results.flat());
  }

  async function scan(value?: unknown) {
    return exclusive(async () => {
      const evidence = await collect(scanInput(value));
      const snapshot = deps.getSnapshot();
      return {
        scannedAt: new Date().toISOString(),
        worktrees: [...evidence.values()].map((entry) => {
          const { activeSessionCount, blocked, review } = assess(entry, snapshot);
          const reason = blocked ?? review;
          const { worktree } = entry;
          return {
            ...worktree,
            activeSessionCount,
            safeToDelete: reason === undefined && !worktree.isMain && activeSessionCount === 0 &&
              worktree.dirtyCount === 0 && worktree.unpushedCount === 0,
            ...(blocked ? { blocked: true } : {}),
            ...(reason ? { reason } : {}),
          };
        }),
      };
    });
  }

  async function remove(value: unknown): Promise<RemoveResult> {
    if (!isRecord(value) || !Array.isArray(value.items)) throw new Error("Invalid worktree cleanup removal request.");
    if (value.items.length > MAX_REMOVE_ITEMS) throw new Error(`Remove at most ${MAX_REMOVE_ITEMS} worktrees per request.`);
    const items: unknown[] = value.items;
    return exclusive(async () => {
      const result: RemoveResult = { deleted: [], failed: [] };
      const scans = new Map<string, Promise<Map<string, Evidence>>>();
      for (const item of items) {
        const path = isRecord(item) && typeof item.path === "string" ? item.path : "";
        try {
          if (!isRecord(item) || !isHostId(item.hostId) || !isOptionalBoolean(item.force) || !isOptionalBoolean(item.isOrphan)) {
            throw new Error("Invalid worktree removal item.");
          }
          if (!isWorktreePath(path)) throw new Error("An absolute worktree path without directory traversal is required.");
          const { hostId } = item;
          const key = worktreeKey(hostId, path);
          let scan = scans.get(hostId);
          if (!scan) {
            scan = collect({ hostId, includeSizes: false });
            scans.set(hostId, scan);
          }
          const rows = await scan;
          const entry = rows.get(key);
          if (!entry) throw new Error("The path was not verified by the current worktree scan.");
          const { blocked, review } = assess(entry, deps.getSnapshot());
          if (blocked) throw new Error(blocked);
          if (item.isOrphan !== undefined && item.isOrphan !== entry.worktree.isOrphan) {
            throw new Error("The worktree's orphan status changed. Scan again before deleting.");
          }
          if (!entry.project) throw new Error("The path was not verified by the current worktree scan.");
          if (review && item.force !== true) throw new Error(`${review} Set force to confirm deletion.`);
          const removal = await deps.removeProjectWorktree({
            id: entry.project.id, token: entry.project.token, hostId, acknowledged: item.force === true,
            endSessions: false, deleteBranch: false,
          });
          if (!removal.ok) throw new Error(removal.error ?? "The worktree could not be deleted.");
          rows.delete(key);
          result.deleted.push(path);
        } catch (error) {
          result.failed.push({ path, error: error instanceof Error ? error.message : String(error) });
        }
      }
      return result;
    });
  }

  return { scan, remove };
}
