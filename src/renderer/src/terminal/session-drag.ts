// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A terminal session dragged from the sidebar (Orca's ai-vault-session-drag): its id rides in the
// drag data under Moshi's own type, and is kept here as well, since a page can read the drag data
// only on drop and the panes need the session while the pointer moves over them.

export const SESSION_DRAG_TYPE = "application/x-moshi-session";

let draggedSessionId: string | undefined;
const endListeners = new Set<() => void>();

/** Called from the row's dragstart. */
export function startSessionDrag(dataTransfer: DataTransfer, sessionId: string): void {
  draggedSessionId = sessionId;
  dataTransfer.setData(SESSION_DRAG_TYPE, sessionId);
}

export function hasSessionDrag(dataTransfer: DataTransfer | null | undefined): boolean {
  return Boolean(dataTransfer && Array.from(dataTransfer.types ?? []).includes(SESSION_DRAG_TYPE));
}

/** The session being dragged, while the drag carries one. */
export function readSessionDrag(dataTransfer: DataTransfer | null | undefined): string | undefined {
  if (!dataTransfer || !hasSessionDrag(dataTransfer)) return undefined;
  return dataTransfer.getData(SESSION_DRAG_TYPE) || draggedSessionId;
}

/**
 * The drag is over: dropped, or let go anywhere. A drop can move the dragged row elsewhere in the
 * sidebar before its dragend, which then never reaches the page; whoever handled the drop says so here.
 */
export function endSessionDrag(): void {
  draggedSessionId = undefined;
  for (const listener of [...endListeners]) listener();
}

export function onSessionDragEnd(listener: () => void): () => void {
  endListeners.add(listener);
  return () => {
    endListeners.delete(listener);
  };
}
