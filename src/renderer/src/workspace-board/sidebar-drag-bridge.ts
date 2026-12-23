// Coordinates dragging a worktree row from the sidebar onto the open Workspace Board
// (or reordering worktrees inside a repository in the sidebar).

export const WORKTREE_DRAG_MIME = "application/x-moshi-worktree-keys";

export interface ActiveSidebarWorktreeDrag {
  keys: readonly string[];
  repoKey?: string;
}

let activeSidebarDrag: ActiveSidebarWorktreeDrag | null = null;

export function startSidebarWorktreeDrag(drag: ActiveSidebarWorktreeDrag, dataTransfer?: DataTransfer): void {
  activeSidebarDrag = drag;
  try {
    dataTransfer?.setData(WORKTREE_DRAG_MIME, JSON.stringify(drag.keys));
  } catch {
    // The local payload is still available if the native transfer rejects a custom type.
  }
}

export function getActiveSidebarWorktreeDrag(): ActiveSidebarWorktreeDrag | null {
  return activeSidebarDrag;
}

export function endSidebarWorktreeDrag(): void {
  activeSidebarDrag = null;
}

export function hasSidebarWorktreeDragPayload(dataTransfer: DataTransfer | null): boolean {
  const types = Array.from(dataTransfer?.types ?? []);
  // Chromium can withhold custom types while crossing native drop targets. The source in this
  // renderer still knows its keys. A native file drag is never a sidebar drag.
  return !types.includes("Files") && (types.includes(WORKTREE_DRAG_MIME) || Boolean(activeSidebarDrag?.keys.length));
}

export function readSidebarWorktreeDragKeys(dataTransfer: DataTransfer | null): string[] {
  if (Array.from(dataTransfer?.types ?? []).includes("Files")) return [];
  if (dataTransfer) {
    try {
      const raw = dataTransfer.getData(WORKTREE_DRAG_MIME);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
        }
      }
    } catch {
      // Ignore malformed external drag data.
    }
  }
  return activeSidebarDrag ? [...activeSidebarDrag.keys] : [];
}
