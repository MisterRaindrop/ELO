// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Marquee / area selection rectangle when dragging across empty space on the Workspace Board.
import { useCallback, useEffect, useRef } from "react";
import type React from "react";
import { BOARD_CARD_SELECTOR } from "./use-board-pointer-drag";

const AREA_SELECTION_DRAG_THRESHOLD = 4;
const AUTO_SCROLL_ZONE_PX = 40;
const AUTO_SCROLL_SPEED_PX = 12;

interface CardRectEntry {
  id: string;
  element: HTMLElement;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface AreaDragState {
  pointerId: number;
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
  additive: boolean;
  baseSelectedIds: Set<string>;
  baseAnchorId: string | null;
  boardRect: DOMRect;
  cardRects: CardRectEntry[];
  previewIds: Set<string>;
  finalAreaIds: string[];
  started: boolean;
  frameId: number | null;
}

function getCardRects(board: HTMLElement): CardRectEntry[] {
  const scroller = board.querySelector<HTMLElement>("[data-workspace-board-lanes-scroller]");
  const scrollerRect = scroller?.getBoundingClientRect();
  const hasScrollerClip = Boolean(scrollerRect && scrollerRect.width > 0 && scrollerRect.height > 0);
  const entries: CardRectEntry[] = [];
  for (const element of board.querySelectorAll<HTMLElement>(BOARD_CARD_SELECTOR)) {
    const id = element.dataset.workspaceBoardCardId;
    if (!id) continue;
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    let left = rect.left;
    let top = rect.top;
    let right = rect.right;
    let bottom = rect.bottom;
    if (hasScrollerClip) {
      left = Math.max(left, scrollerRect!.left);
      top = Math.max(top, scrollerRect!.top);
      right = Math.min(right, scrollerRect!.right);
      bottom = Math.min(bottom, scrollerRect!.bottom);
    }
    const laneScroll = element.closest<HTMLElement>("[data-workspace-board-lane-scroll]");
    if (laneScroll) {
      const lr = laneScroll.getBoundingClientRect();
      if (lr.width > 0 && lr.height > 0) {
        left = Math.max(left, lr.left);
        top = Math.max(top, lr.top);
        right = Math.min(right, lr.right);
        bottom = Math.min(bottom, lr.bottom);
      }
    }
    if (right <= left || bottom <= top) continue;
    entries.push({ id, element, left, top, right, bottom });
  }
  return entries;
}

function setOverlayRect(
  overlay: HTMLDivElement | null,
  rect: { left: number; top: number; width: number; height: number } | null,
): void {
  if (!overlay) return;
  if (!rect) {
    overlay.style.display = "none";
    return;
  }
  overlay.style.display = "block";
  overlay.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0)`;
  overlay.style.width = `${rect.width}px`;
  overlay.style.height = `${rect.height}px`;
}

function clearPreviewSelection(
  board: HTMLElement | null,
  cardRects: readonly CardRectEntry[],
  previewIds: Set<string>,
): void {
  for (const entry of cardRects) {
    if (previewIds.has(entry.id)) {
      entry.element.removeAttribute("data-workspace-board-card-area-selected");
    }
  }
  if (board) {
    for (const element of board.querySelectorAll<HTMLElement>("[data-workspace-board-card-area-selected]")) {
      element.removeAttribute("data-workspace-board-card-area-selected");
    }
  }
  previewIds.clear();
}

function updatePreviewSelection(
  cardRects: readonly CardRectEntry[],
  previewIds: Set<string>,
  baseSelectedIds: ReadonlySet<string>,
  additive: boolean,
  areaIds: readonly string[],
): void {
  const next = new Set<string>(additive ? baseSelectedIds : []);
  for (const id of areaIds) next.add(id);
  for (const entry of cardRects) {
    const selected = next.has(entry.id);
    if (selected && !previewIds.has(entry.id)) {
      entry.element.setAttribute("data-workspace-board-card-area-selected", "true");
      previewIds.add(entry.id);
    } else if (!selected && previewIds.has(entry.id)) {
      entry.element.removeAttribute("data-workspace-board-card-area-selected");
      previewIds.delete(entry.id);
    }
  }
}

function shouldIgnoreAreaStart(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true;
  return Boolean(
    target.closest(
      `${BOARD_CARD_SELECTOR}, button, a, input, textarea, select, [role="menu"], [role="separator"], [data-workspace-pin-drop-target]`,
    ),
  );
}

export function useWorkspaceBoardAreaSelection(params: {
  open: boolean;
  boardRef: React.RefObject<HTMLDivElement | null>;
  overlayRef: React.RefObject<HTMLDivElement | null>;
  selectedKeys: ReadonlySet<string>;
  selectionAnchorId: string | null;
  updateSelectionForArea(
    areaIds: readonly string[],
    additive: boolean,
    baseSelectedIds: ReadonlySet<string>,
    baseAnchorId: string | null,
  ): void;
}): {
  handleAreaSelectionPointerDown: (event: React.PointerEvent<HTMLDivElement>) => void;
} {
  const { open, boardRef, overlayRef, selectedKeys, selectionAnchorId, updateSelectionForArea } = params;
  const dragRef = useRef<AreaDragState | null>(null);
  const updateSelectionRef = useRef(updateSelectionForArea);
  updateSelectionRef.current = updateSelectionForArea;

  const cancelDrag = useCallback(() => {
    const state = dragRef.current;
    if (state?.frameId !== null && state?.frameId !== undefined) {
      window.cancelAnimationFrame(state.frameId);
    }
    if (state) clearPreviewSelection(boardRef.current, state.cardRects, state.previewIds);
    dragRef.current = null;
    setOverlayRect(overlayRef.current, null);
  }, [boardRef, overlayRef]);

  const flush = useCallback(() => {
    const state = dragRef.current;
    if (!state) return;
    state.frameId = null;
    const dx = state.currentX - state.startX;
    const dy = state.currentY - state.startY;
    if (!state.started && Math.hypot(dx, dy) < AREA_SELECTION_DRAG_THRESHOLD) return;
    state.started = true;

    const board = boardRef.current;
    if (board) {
      state.boardRect = board.getBoundingClientRect();
      state.cardRects = getCardRects(board);
    }

    const left = Math.min(state.startX, state.currentX);
    const top = Math.min(state.startY, state.currentY);
    const right = Math.max(state.startX, state.currentX);
    const bottom = Math.max(state.startY, state.currentY);

    const clippedLeft = Math.max(left, state.boardRect.left);
    const clippedTop = Math.max(top, state.boardRect.top);
    const clippedRight = Math.min(right, state.boardRect.right);
    const clippedBottom = Math.min(bottom, state.boardRect.bottom);

    if (clippedRight <= clippedLeft || clippedBottom <= clippedTop) {
      state.finalAreaIds = [];
      setOverlayRect(overlayRef.current, null);
      updatePreviewSelection(state.cardRects, state.previewIds, state.baseSelectedIds, state.additive, []);
      return;
    }

    setOverlayRect(overlayRef.current, {
      left: clippedLeft - state.boardRect.left,
      top: clippedTop - state.boardRect.top,
      width: clippedRight - clippedLeft,
      height: clippedBottom - clippedTop,
    });

    const areaIds: string[] = [];
    for (const card of state.cardRects) {
      if (card.right >= clippedLeft && card.left <= clippedRight && card.bottom >= clippedTop && card.top <= clippedBottom) {
        areaIds.push(card.id);
      }
    }
    state.finalAreaIds = areaIds;
    updatePreviewSelection(state.cardRects, state.previewIds, state.baseSelectedIds, state.additive, areaIds);

    // Subtle vertical auto-scroll if dragging near top/bottom of a lane scroll container.
    if (board) {
      for (const laneScroll of board.querySelectorAll<HTMLElement>("[data-workspace-board-lane-scroll]")) {
        const rect = laneScroll.getBoundingClientRect();
        if (state.currentX < rect.left || state.currentX > rect.right) continue;
        if (state.currentY < rect.top + AUTO_SCROLL_ZONE_PX && laneScroll.scrollTop > 0) {
          laneScroll.scrollTop = Math.max(0, laneScroll.scrollTop - AUTO_SCROLL_SPEED_PX);
          state.cardRects = getCardRects(board);
        } else if (state.currentY > rect.bottom - AUTO_SCROLL_ZONE_PX && laneScroll.scrollTop + laneScroll.clientHeight < laneScroll.scrollHeight) {
          laneScroll.scrollTop += AUTO_SCROLL_SPEED_PX;
          state.cardRects = getCardRects(board);
        }
      }
    }
  }, [boardRef, overlayRef]);

  const scheduleFlush = useCallback(() => {
    const state = dragRef.current;
    if (!state || state.frameId !== null) return;
    state.frameId = window.requestAnimationFrame(flush);
  }, [flush]);

  const finishDrag = useCallback((event: PointerEvent) => {
    const state = dragRef.current;
    if (!state) return;
    state.currentX = event.clientX;
    state.currentY = event.clientY;
    if (state.frameId !== null) {
      window.cancelAnimationFrame(state.frameId);
      state.frameId = null;
    }
    flush();
    if (state.started) {
      updateSelectionRef.current(state.finalAreaIds, state.additive, state.baseSelectedIds, state.baseAnchorId);
    } else if (!state.additive && state.baseSelectedIds.size > 0) {
      // Plain click on empty board space clears selection.
      updateSelectionRef.current([], false, state.baseSelectedIds, state.baseAnchorId);
    }
    clearPreviewSelection(boardRef.current, state.cardRects, state.previewIds);
    dragRef.current = null;
    setOverlayRect(overlayRef.current, null);
  }, [boardRef, flush, overlayRef]);

  const handleAreaSelectionPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current !== null || event.button !== 0 || event.pointerType === "touch" || shouldIgnoreAreaStart(event.target)) return;
    const board = boardRef.current;
    if (!board) return;
    const isMac = navigator.userAgent.includes("Mac");
    const additive = event.shiftKey || (isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      currentX: event.clientX,
      currentY: event.clientY,
      additive,
      baseSelectedIds: new Set(selectedKeys),
      baseAnchorId: selectionAnchorId,
      boardRect: board.getBoundingClientRect(),
      cardRects: getCardRects(board),
      previewIds: new Set(),
      finalAreaIds: [],
      started: false,
      frameId: null,
    };
    event.preventDefault();
  }, [boardRef, selectedKeys, selectionAnchorId]);

  useEffect(() => {
    if (!open) {
      cancelDrag();
      return;
    }
    const handlePointerMove = (event: PointerEvent): void => {
      const state = dragRef.current;
      if (!state || event.pointerId !== state.pointerId) return;
      state.currentX = event.clientX;
      state.currentY = event.clientY;
      event.preventDefault();
      scheduleFlush();
    };
    const handlePointerUp = (event: PointerEvent): void => {
      const state = dragRef.current;
      if (!state || event.pointerId !== state.pointerId) return;
      event.preventDefault();
      finishDrag(event);
    };
    const handlePointerCancel = (event: PointerEvent): void => {
      const state = dragRef.current;
      if (!state || event.pointerId !== state.pointerId) return;
      event.preventDefault();
      cancelDrag();
    };
    const refreshBounds = (): void => {
      const state = dragRef.current;
      const board = boardRef.current;
      if (!state || !board) return;
      clearPreviewSelection(board, state.cardRects, state.previewIds);
      state.boardRect = board.getBoundingClientRect();
      state.cardRects = getCardRects(board);
      scheduleFlush();
    };
    document.addEventListener("pointermove", handlePointerMove, true);
    document.addEventListener("pointerup", handlePointerUp, true);
    document.addEventListener("pointercancel", handlePointerCancel, true);
    document.addEventListener("scroll", refreshBounds, true);
    window.addEventListener("resize", refreshBounds);
    window.addEventListener("blur", cancelDrag);
    return () => {
      document.removeEventListener("pointermove", handlePointerMove, true);
      document.removeEventListener("pointerup", handlePointerUp, true);
      document.removeEventListener("pointercancel", handlePointerCancel, true);
      document.removeEventListener("scroll", refreshBounds, true);
      window.removeEventListener("resize", refreshBounds);
      window.removeEventListener("blur", cancelDrag);
      cancelDrag();
    };
  }, [boardRef, cancelDrag, finishDrag, open, scheduleFlush]);

  return { handleAreaSelectionPointerDown };
}
