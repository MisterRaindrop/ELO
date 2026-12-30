import { useCallback, useSyncExternalStore, type SetStateAction } from "react";
import type { ComposerAttachment } from "../../../shared/attachments";
import type { WorktreeOverview } from "../../../shared/worktrees";
import { normalizeDirectory } from "../../../shared/activity-session";
import { isValidCloudProjectId } from "../../../shared/cloud-sessions";
import { revokeOwnedAttachmentPreview } from "../attachments/attachment-client";
import type { NewSessionContext } from "./SessionHub";
import type { WorktreeStart } from "./NewWorktreeOptions";
import { isPathMuted, worktreeKey } from "./worktree-groups";
import { projectKey } from "./projects";

export interface PastedImage {
  key: number;
  name: string;
  mimeType: string;
  data: string;
  preview: string;
}

export interface NewSessionDraft {
  prompt: string;
  images: PastedImage[];
  attachments: ComposerAttachment[];
  hostId?: string;
  directory?: string;
  cloudTarget?: "Codex" | "AGY";
  cloudProjectId?: string;
  cloudEnvId?: string;
  cloudProject?: string;
  context?: NewSessionContext;
  checkout: "current" | "worktree";
  start: WorktreeStart;
  taskName: string;
  branchName: string;
  runSetup: boolean;
  name: string;
  /** Set when the user explicitly chooses checkout, so async defaults cannot undo it on return. */
  checkoutChosen: boolean;
  initialized: boolean;
}

export const NEW_SESSION_DRAFT_KEY = "moshi-hub.new-session-draft.v1";
export const NEW_SESSION_RECENT_KEY = "moshi-hub.new-session.recent-directories";
const RECENT_LIMIT = 8;

const recentListeners = new Set<() => void>();

export function readRecentDirectories(): Record<string, string[]> {
  try {
    const stored = JSON.parse(window.localStorage.getItem(NEW_SESSION_RECENT_KEY) ?? "null") as unknown;
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
    return Object.fromEntries(Object.entries(stored as Record<string, unknown>)
      .map(([hostId, list]) => [hostId, Array.isArray(list) ? list.filter((item): item is string => typeof item === "string" && item.startsWith("/")) : []]));
  } catch {
    return {};
  }
}

export function rememberRecentDirectory(hostId: string, directory: string): Record<string, string[]> {
  const recent = readRecentDirectories();
  recent[hostId] = [directory, ...(recent[hostId] ?? []).filter((item) => item !== directory)].slice(0, RECENT_LIMIT);
  try {
    window.localStorage.setItem(NEW_SESSION_RECENT_KEY, JSON.stringify(recent));
  } catch {
    // Only a convenience.
  }
  recentListeners.forEach((listener) => listener());
  return recent;
}

/** Removes deleted worktree paths (and any subdirectories under them) from persisted recent directories. */
export function forgetRecentDirectories(removed: ReadonlyArray<{ hostId: string; path: string }>): Record<string, string[]> {
  const recent = readRecentDirectories();
  if (!removed.length) return recent;
  let changed = false;
  const next: Record<string, string[]> = {};
  for (const [hostId, list] of Object.entries(recent)) {
    const kept = list.filter((dir) => !isPathMuted(removed, hostId, dir));
    if (kept.length !== list.length) changed = true;
    if (kept.length) next[hostId] = kept;
  }
  if (!changed) return recent;
  try {
    window.localStorage.setItem(NEW_SESSION_RECENT_KEY, JSON.stringify(next));
  } catch {
    // Only a convenience.
  }
  recentListeners.forEach((listener) => listener());
  return next;
}

export function subscribeRecentDirectories(listener: () => void): () => void {
  recentListeners.add(listener);
  return () => { recentListeners.delete(listener); };
}

export interface DeletedWorktreeEntry {
  hostId: string;
  path: string;
  repo?: string;
  endedSessions?: readonly string[];
  removedChats?: readonly string[];
}

/** Finds the deepest removed worktree entry matching a directory on a host. */
export function findRemovedWorktreeMatch<T extends { hostId: string; path: string }>(
  removed: readonly T[],
  hostId: string | undefined,
  dirPath: string | undefined,
): T | undefined {
  if (!hostId || !dirPath || !removed.length) return undefined;
  const normalized = normalizeDirectory(dirPath);
  if (!normalized) return undefined;
  let best: T | undefined;
  let bestLen = -1;
  for (const entry of removed) {
    if (entry.hostId !== hostId) continue;
    const base = normalizeDirectory(entry.path);
    if (!base) continue;
    if (normalized === base || normalized.startsWith(base === "/" ? "/" : `${base}/`)) {
      if (base.length > bestLen) {
        best = entry;
        bestLen = base.length;
      }
    }
  }
  return best;
}

/** Resolves a deleted worktree's parent repository path from a host's cached worktree overview. */
export function findWorktreeRepo(overview: WorktreeOverview | undefined, worktreePath: string): string | undefined {
  if (!overview) return undefined;
  const normalized = normalizeDirectory(worktreePath);
  if (!normalized) return undefined;
  for (const repo of overview.repos) {
    if (repo.worktrees.some((wt) => normalizeDirectory(wt.path) === normalized)) {
      return repo.path;
    }
  }
  for (const [dir, info] of Object.entries(overview.directories)) {
    if (normalizeDirectory(info.worktree) === normalized || normalizeDirectory(dir) === normalized) {
      return info.repo;
    }
  }
  return undefined;
}

function resolveFallbackDirectory(
  entry: { hostId: string; path: string; repo?: string },
  removed: ReadonlyArray<{ hostId: string; path: string }>,
): string | undefined {
  const repo = normalizeDirectory(entry.repo);
  const path = normalizeDirectory(entry.path);
  if (repo && repo !== path && !isPathMuted(removed, entry.hostId, repo)) return repo;
  return undefined;
}

function cleanComposerContext(
  context: NewSessionContext,
  targetEntry: { hostId: string; path: string; repo?: string },
  fallbackDirectory: string | undefined,
  removedKeys: ReadonlySet<string>,
): NewSessionContext {
  const {
    fromWorktree: _fromWorktree,
    parentWorktreeKey,
    directory: _directory,
    ...rest
  } = context;
  return {
    ...rest,
    hostId: targetEntry.hostId,
    ...(fallbackDirectory ? { directory: fallbackDirectory } : {}),
    ...(parentWorktreeKey && !removedKeys.has(parentWorktreeKey) ? { parentWorktreeKey } : {}),
  };
}

/** Reconciles NewSessionPage draft and context state after one or more worktrees are deleted. */
export function reconcileDeletedWorktreesInComposer({
  removed,
  draft,
  newSessionContext,
  activeViewRemovedEntry,
}: {
  removed: readonly DeletedWorktreeEntry[];
  draft: NewSessionDraft;
  newSessionContext?: NewSessionContext;
  activeViewRemovedEntry?: DeletedWorktreeEntry;
}): {
  draftPatch?: Partial<NewSessionDraft>;
  contextChanged: boolean;
  nextNewSessionContext?: NewSessionContext;
  clearParentWorktreeRef: boolean;
} {
  if (!removed.length) {
    return { contextChanged: false, nextNewSessionContext: newSessionContext, clearParentWorktreeRef: false };
  }
  const removedKeys = new Set<string>();
  for (const entry of removed) {
    const normalized = normalizeDirectory(entry.path);
    if (!normalized) continue;
    removedKeys.add(worktreeKey(entry.hostId, normalized));
    removedKeys.add(projectKey(entry.hostId, normalized));
  }

  let draftPatch: Partial<NewSessionDraft> | undefined;
  const matchedDraftEntry = findRemovedWorktreeMatch(removed, draft.hostId, draft.directory);
  const staleDraftParent = Boolean(draft.context?.parentWorktreeKey && removedKeys.has(draft.context.parentWorktreeKey));

  // Repair only checkout state on an existing draft. In particular, deleting its
  // local directory must never turn a cloud request into a local launch.
  const retarget = matchedDraftEntry ?? (activeViewRemovedEntry && !hasNewSessionDraft(draft) ? activeViewRemovedEntry : undefined);
  if (retarget) {
    const fallbackDirectory = resolveFallbackDirectory(retarget, removed);
    draftPatch = {
      hostId: retarget.hostId,
      directory: fallbackDirectory,
      context: matchedDraftEntry && draft.context
        ? cleanComposerContext(draft.context, retarget, fallbackDirectory, removedKeys)
        : undefined,
      checkout: "current",
      start: { kind: "head" },
      taskName: "",
      branchName: "",
      runSetup: true,
      checkoutChosen: false,
      initialized: Boolean(retarget.hostId),
    };
  } else if (staleDraftParent && draft.context) {
    const { parentWorktreeKey: _stale, ...restContext } = draft.context;
    draftPatch = { context: restContext };
  }

  let contextChanged = false;
  let nextNewSessionContext = newSessionContext;
  let clearParentWorktreeRef = staleDraftParent;

  if (newSessionContext) {
    const matchedContextEntry = findRemovedWorktreeMatch(removed, newSessionContext.hostId, newSessionContext.directory);
    const staleContextParent = Boolean(
      newSessionContext.parentWorktreeKey && removedKeys.has(newSessionContext.parentWorktreeKey),
    );
    if (matchedContextEntry) {
      const fallbackDirectory = resolveFallbackDirectory(matchedContextEntry, removed);
      nextNewSessionContext = cleanComposerContext(newSessionContext, matchedContextEntry, fallbackDirectory, removedKeys);
      contextChanged = true;
      if (staleContextParent) clearParentWorktreeRef = true;
    } else if (staleContextParent) {
      const { parentWorktreeKey: _stale, ...restContext } = newSessionContext;
      nextNewSessionContext = restContext;
      contextChanged = true;
      clearParentWorktreeRef = true;
    }
  }

  return { draftPatch, contextChanged, nextNewSessionContext, clearParentWorktreeRef };
}

function blankDraft(): NewSessionDraft {
  return {
    prompt: "", images: [], attachments: [], cloudTarget: undefined, cloudProjectId: undefined, cloudEnvId: undefined, cloudProject: undefined,
    checkout: "current", start: { kind: "head" }, taskName: "", branchName: "", runSetup: true,
    name: "", checkoutChosen: false, initialized: false,
  };
}

export function hasNewSessionDraft(draft: NewSessionDraft): boolean {
  return Boolean(draft.prompt.trim() || draft.images.length || draft.attachments.length || draft.name.trim() || draft.taskName.trim()
    || draft.cloudTarget || draft.cloudProjectId || draft.cloudEnvId?.trim() || draft.cloudProject?.trim()
    || draft.branchName.trim() || draft.checkoutChosen || draft.start.kind !== "head" || !draft.runSetup);
}

/** App-owned, in-memory images; sessionStorage contains text/form values only. */
export function createNewSessionDraftStore(persist = false) {
  let draft = blankDraft();
  if (persist) {
    try {
      const saved: unknown = JSON.parse(sessionStorage.getItem(NEW_SESSION_DRAFT_KEY) ?? "null");
      if (saved && typeof saved === "object" && !Array.isArray(saved)) {
        const value = saved as Record<string, unknown>;
        for (const key of ["prompt", "hostId", "directory", "taskName", "branchName", "name", "cloudEnvId", "cloudProject"] as const) {
          if (typeof value[key] === "string") Object.assign(draft, { [key]: value[key] });
        }
        if (value.cloudTarget === "Codex" || value.cloudTarget === "AGY") draft.cloudTarget = value.cloudTarget;
        if (isValidCloudProjectId(value.cloudProjectId)) draft.cloudProjectId = value.cloudProjectId;
        if (value.checkout === "current" || value.checkout === "worktree") draft.checkout = value.checkout;
        if (typeof value.runSetup === "boolean") draft.runSetup = value.runSetup;
        if (typeof value.checkoutChosen === "boolean") draft.checkoutChosen = value.checkoutChosen;
        const start = value.start as Record<string, unknown> | null;
        if (start?.kind === "head") draft.start = { kind: "head" };
        else if ((start?.kind === "local" || start?.kind === "remote") && typeof start.ref === "string") draft.start = { kind: start.kind, ref: start.ref };
        else if (start?.kind === "commit" && typeof start.sha === "string") draft.start = { kind: "commit", sha: start.sha };
        draft.initialized = true;
      }
    } catch { /* Storage may be disabled or contain an older draft. */ }
  }
  const listeners = new Set<() => void>();
  const update = (patch: Partial<NewSessionDraft>): void => {
    const next = { ...draft, ...patch };
    if ((next.hostId !== draft.hostId || next.directory !== draft.directory) && !Object.hasOwn(patch, "context") && next.context) {
      // Worktree ancestry belongs to the target at which the composer was opened.
      const context = draft.initialized ? (next.context.folderId ? { folderId: next.context.folderId } : {}) : next.context;
      next.context = { ...context, hostId: next.hostId, directory: next.directory };
    }
    for (const image of draft.images) {
      if (!next.images.some((kept) => kept.preview === image.preview)) URL.revokeObjectURL(image.preview);
    }
    for (const attachment of draft.attachments) {
      if (attachment.ownsPreviewUrl && attachment.previewUrl
        && !next.attachments.some((kept) => kept.previewUrl === attachment.previewUrl)) {
        revokeOwnedAttachmentPreview(attachment);
      }
    }
    draft = next;
    if (persist) {
      try {
        const { images: _images, attachments: _attachments, context: _context, ...text } = draft;
        sessionStorage.setItem(NEW_SESSION_DRAFT_KEY, JSON.stringify(text));
      } catch { /* The in-memory draft remains available. */ }
    }
    listeners.forEach((listener) => listener());
  };
  return {
    getSnapshot: () => draft,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    update,
    clear: () => update({ ...blankDraft(), hostId: draft.hostId, directory: draft.directory, context: draft.context, initialized: true }),
    /** App teardown/unload releases binary resources while retaining the saved text. */
    dispose: () => {
      for (const image of draft.images) URL.revokeObjectURL(image.preview);
      for (const attachment of draft.attachments) revokeOwnedAttachmentPreview(attachment);
      draft = { ...draft, images: [], attachments: [] };
    },
  };
}

export type NewSessionDraftStore = ReturnType<typeof createNewSessionDraftStore>;

export function useNewSessionDraftField<K extends keyof NewSessionDraft>(store: NewSessionDraftStore, key: K) {
  const draft = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const set = useCallback((value: SetStateAction<NewSessionDraft[K]>): void => {
    const previous = store.getSnapshot()[key];
    store.update({ [key]: typeof value === "function" ? (value as (current: NewSessionDraft[K]) => NewSessionDraft[K])(previous) : value });
  }, [store, key]);
  return [draft[key], set] as const;
}
