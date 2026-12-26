// Shared by the flat sidebar, legacy worktree rows and the lazy board. Directory keys
// describe a project, whereas checkout keys identify a specific worktree within it.
import { SESSION_DRAG_TYPE } from "../terminal/session-drag";

export const PROJECT_DRAG_MIME = "application/x-moshi-project";
export const WORKTREE_DRAG_MIME = "application/x-moshi-worktree-keys";

export interface ActiveSidebarWorktreeDrag {
  keys: readonly string[];
  repoKey?: string;
}

let activeSidebarDrag: ActiveSidebarWorktreeDrag | { project: string } | null = null;

function startDrag(payload: ActiveSidebarWorktreeDrag | { project: string }, dataTransfer?: DataTransfer): void {
  activeSidebarDrag = payload;
  if (!dataTransfer) return;
  dataTransfer.effectAllowed = "move";
  try {
    if ("project" in payload) dataTransfer.setData(PROJECT_DRAG_MIME, JSON.stringify(payload.project));
    else dataTransfer.setData(WORKTREE_DRAG_MIME, JSON.stringify(payload.keys));
  } catch {
    // The local payload is still available if the native transfer rejects a custom type.
  }
}

export function startSidebarProjectDrag(project: string, dataTransfer: DataTransfer): void {
  startDrag({ project }, dataTransfer);
}

export function startSidebarWorktreeDrag(drag: ActiveSidebarWorktreeDrag, dataTransfer?: DataTransfer): void {
  startDrag(drag, dataTransfer);
}

export function getActiveSidebarWorktreeDrag(): ActiveSidebarWorktreeDrag | null {
  return activeSidebarDrag && "keys" in activeSidebarDrag ? activeSidebarDrag : null;
}

export function endSidebarWorktreeDrag(): void {
  activeSidebarDrag = null;
}

/** An explicit session or external file must never inherit a stale local checkout.
 * Chromium can withhold custom types during dragover, so fall back to this renderer. */
function workspaceDragType(dataTransfer: DataTransfer | null): string | undefined {
  const types = dataTransfer?.types ?? [];
  if (types.includes("Files") || types.includes(SESSION_DRAG_TYPE)) return undefined;
  if (types.includes(PROJECT_DRAG_MIME)) return PROJECT_DRAG_MIME;
  if (types.includes(WORKTREE_DRAG_MIME)) return WORKTREE_DRAG_MIME;
  if (!activeSidebarDrag) return undefined;
  if ("project" in activeSidebarDrag) return PROJECT_DRAG_MIME;
  return activeSidebarDrag.keys.length ? WORKTREE_DRAG_MIME : undefined;
}

export function hasSidebarWorktreeDragPayload(dataTransfer: DataTransfer | null): boolean {
  return workspaceDragType(dataTransfer) === WORKTREE_DRAG_MIME;
}

export function hasSidebarWorkspaceDrag(dataTransfer: DataTransfer | null): boolean {
  return Boolean(workspaceDragType(dataTransfer));
}

export function readSidebarWorkspaceKeys(dataTransfer: DataTransfer | null): string[] {
  const type = workspaceDragType(dataTransfer);
  if (!type) return [];
  let raw: string | undefined;
  try {
    raw = dataTransfer?.getData(type);
  } catch {
    // Reading from a protected native drag store can throw. The local source still knows its keys.
  }
  if (!raw) {
    if (!activeSidebarDrag) return [];
    return "project" in activeSidebarDrag ? [activeSidebarDrag.project] : [...activeSidebarDrag.keys];
  }
  try {
    const parsed = JSON.parse(raw);
    const keys = type === PROJECT_DRAG_MIME ? [parsed] : parsed;
    return Array.isArray(keys) && keys.every((key) => typeof key === "string" && key.length > 0) ? keys : [];
  } catch {
    return [];
  }
}

export function readSidebarWorktreeDragKeys(dataTransfer: DataTransfer | null): string[] {
  return hasSidebarWorktreeDragPayload(dataTransfer) ? readSidebarWorkspaceKeys(dataTransfer) : [];
}
