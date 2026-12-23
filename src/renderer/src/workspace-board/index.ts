export { WorkspaceBoard, type WorkspaceBoardProps } from "./WorkspaceBoard";
export { buildWorkspaceBoardProjection, type WorkspaceBoardItem, type WorkspaceBoardProjection } from "./board-projection";
export {
  buildManualOrderUpdatesForGroupDrop,
  buildSparseManualOrderUpdates,
  moveWorktreeIdsWithinGroup,
  shouldWriteManualOrderForGroupDrop,
  type WorktreeDragGroup,
} from "./manual-order";
export {
  areSelectionsEqual,
  getSelectionIntent,
  pruneSelection,
  updateAreaSelection,
  updateSelection,
} from "./multi-selection";
export { resolveFullLaneDropIndex } from "./filtered-drop-index";
export {
  endSidebarWorktreeDrag,
  getActiveSidebarWorktreeDrag,
  hasSidebarWorktreeDragPayload,
  readSidebarWorktreeDragKeys,
  startSidebarWorktreeDrag,
  WORKTREE_DRAG_MIME,
} from "./sidebar-drag-bridge";
export { getWorkspaceStatusVisual, WorkspaceStatusIcon } from "./status-visuals";
