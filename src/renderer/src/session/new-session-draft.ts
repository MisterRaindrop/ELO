import { useCallback, useSyncExternalStore, type SetStateAction } from "react";
import type { NewSessionContext } from "./SessionHub";
import type { WorktreeStart } from "./NewWorktreeOptions";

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
  hostId?: string;
  directory?: string;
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

function blankDraft(): NewSessionDraft {
  return { prompt: "", images: [], checkout: "current", start: { kind: "head" }, taskName: "", branchName: "", runSetup: true, name: "", checkoutChosen: false, initialized: false };
}

export function hasNewSessionDraft(draft: NewSessionDraft): boolean {
  return Boolean(draft.prompt.trim() || draft.images.length || draft.name.trim() || draft.taskName.trim()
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
        for (const key of ["prompt", "hostId", "directory", "taskName", "branchName", "name"] as const) {
          if (typeof value[key] === "string") Object.assign(draft, { [key]: value[key] });
        }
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
    draft = next;
    if (persist) {
      try {
        const { images: _images, context: _context, ...text } = draft;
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
    dispose: () => { for (const image of draft.images) URL.revokeObjectURL(image.preview); draft = { ...draft, images: [] }; },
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
