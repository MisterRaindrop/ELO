// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Pointer-based drag-and-drop for Workspace Board cards: cloned floating preview (with stacked
// multi-selection badge), glowing insertion indicator, gap-tolerant lane hit-testing, pin drop
// zone support, and edge auto-scrolling.
import { useCallback, useEffect, useRef } from "react";
import type React from "react";
import type { WorkspaceStatus } from "../../../shared/worktrees";
import { overlayRoot } from "../overlay-root";

export const BOARD_CARD_SELECTOR = "[data-workspace-board-card-id]";
export const STATUS_DROP_TARGET_SELECTOR = "[data-workspace-status-drop-target]";
export const PIN_DROP_TARGET_SELECTOR = "[data-workspace-pin-drop-target]";

const POINTER_DRAG_THRESHOLD = 5;
const STATUS_DROP_GAP_TOLERANCE_PX = 24;
const COMMIT_TARGET_FALLBACK_TOLERANCE_PX = 8;
const EDGE_SCROLL_ZONE_PX = 48;
const EDGE_SCROLL_MAX_PX = 14;

const POINTER_CARD_DRAGGING_ATTR = "data-workspace-board-card-pointer-dragging";
const POINTER_DRAG_CARD_ATTR = "data-workspace-board-card-drag-card";
const POINTER_DRAG_COUNT_ATTR = "data-workspace-board-card-drag-count";
const POINTER_DRAGGING_ATTR = "data-workspace-board-pointer-dragging";
const POINTER_DRAG_PREVIEW_ATTR = "data-workspace-board-card-drag-preview";
const POINTER_DRAG_STACK_ATTR = "data-workspace-board-card-drag-stack";
const POINTER_DROP_INDICATOR_ATTR = "data-workspace-board-card-drop-indicator";

export interface BoardCardDropRect {
  top: number;
  bottom: number;
  index?: number;
}

export interface BoardStatusDropRect {
  status: WorkspaceStatus;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface BoardCardDropTarget {
  status: WorkspaceStatus | null;
  isPinDrop: boolean;
  dropIndex: number;
  laneRect?: { left: number; top: number; width: number };
  cardRects?: readonly BoardCardDropRect[];
  cardOriginY?: number;
}

interface TrackedDropTarget {
  target: BoardCardDropTarget;
  x: number;
  y: number;
}

interface DragState {
  pointerId: number;
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
  worktreeKeys: string[];
  sourceCard: HTMLElement;
  preview: HTMLElement | null;
  previewOffsetX: number;
  previewOffsetY: number;
  liftPreview: boolean;
  started: boolean;
  frameId: number | null;
  latestDropTarget: TrackedDropTarget | null;
  geometry: BoardDropGeometry;
}

export function resolveStatusDropTargetFromRects(
  rects: readonly BoardStatusDropRect[],
  x: number,
  y: number | null,
  gapTolerance = STATUS_DROP_GAP_TOLERANCE_PX,
): WorkspaceStatus | null {
  let nearest: { status: WorkspaceStatus; distance: number } | null = null;
  for (const rect of rects) {
    if (y !== null && (y < rect.top || y > rect.bottom)) continue;
    if (x >= rect.left && x <= rect.right) return rect.status;
    const distance = x < rect.left ? rect.left - x : x - rect.right;
    if (distance > gapTolerance) continue;
    if (!nearest || distance < nearest.distance) {
      nearest = { status: rect.status, distance };
    }
  }
  return nearest?.status ?? null;
}

function firstMatchingSlot(
  rects: readonly BoardCardDropRect[],
  matches: (rect: BoardCardDropRect, index: number) => boolean,
): number {
  let low = 0, high = rects.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (matches(rects[mid], mid)) high = mid;
    else low = mid + 1;
  }
  return low;
}

export function resolveCardDropIndexFromRects(
  rects: readonly BoardCardDropRect[],
  y: number,
): number {
  const slot = firstMatchingSlot(rects, (rect) => y < (rect.top + rect.bottom) / 2);
  if (slot < rects.length) return rects[slot].index ?? slot;
  const last = rects.at(-1);
  return last?.index !== undefined ? last.index + 1 : rects.length;
}

export function resolveCardDropIndicatorY(
  rects: readonly BoardCardDropRect[],
  dropIndex: number,
  laneTop: number,
): number {
  if (rects.length === 0) return laneTop + 14;
  const slot = firstMatchingSlot(rects, (rect, index) => (rect.index ?? index) >= dropIndex);
  if (slot === rects.length) return rects.at(-1)!.bottom + 4;
  if (slot === 0) return rects[0]!.top - 4;
  return (rects[slot - 1]!.bottom + rects[slot]!.top) / 2;
}

function getLaneCardDropRects(lane: HTMLElement, origin = 0, cards?: Map<Element, BoardCardDropRect>): BoardCardDropRect[] {
  const rects: BoardCardDropRect[] = [];
  for (const card of lane.querySelectorAll<HTMLElement>(BOARD_CARD_SELECTOR)) {
    if (!card.getClientRects().length) continue;
    const rect = card.getBoundingClientRect();
    const parsed = Number.parseInt(card.dataset.workspaceBoardCardIndex ?? "", 10);
    const item = { top: rect.top - origin, bottom: rect.bottom - origin, ...(Number.isInteger(parsed) ? { index: parsed } : {}) };
    cards?.set(card, item);
    rects.push(item);
  }
  return rects;
}

/** Capture a lane on first hover, in scroll-content coordinates. Lifetime is one drag. */
export class BoardDropGeometry {
  private readonly lanes = new Map<HTMLElement, { rects: BoardCardDropRect[]; disconnect(): void }>();

  rects(lane: HTMLElement, origin: number): BoardCardDropRect[] {
    const cached = this.lanes.get(lane);
    if (cached) return cached.rects;
    const cards = new Map<Element, BoardCardDropRect>();
    const rects = getLaneCardDropRects(lane, origin, cards);
    const invalidate = () => {
      this.lanes.get(lane)?.disconnect();
      this.lanes.delete(lane);
    };
    // Reordering or filtering changes the slots. Ignore churn inside cards:
    // their actual height changes are delivered separately by ResizeObserver.
    const mutations = new MutationObserver((records) => {
      if (records.some((record) => record.type === "attributes" ||
        (record.target instanceof Element && !record.target.closest(BOARD_CARD_SELECTOR)))) invalidate();
    });
    mutations.observe(lane, { subtree: true, childList: true, attributeFilter: ["data-workspace-board-card-index", "data-workspace-board-card-id"] });

    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver((entries) => {
      const changed = new Map<BoardCardDropRect, number>();
      for (const entry of entries) {
        const rect = cards.get(entry.target);
        if (!rect) continue;
        const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
        if (height === 0) { invalidate(); return; }
        const delta = height - (rect.bottom - rect.top);
        if (Math.abs(delta) > 0.01) changed.set(rect, delta);
      }
      if (!changed.size) return;
      // The lane is a single flex column with a fixed gap. Apply all changed
      // heights in one pass, without reading the following cards' layout.
      let offset = 0;
      for (const rect of rects) {
        rect.top += offset;
        offset += changed.get(rect) ?? 0;
        rect.bottom += offset;
      }
    });
    if (resize) for (const card of cards.keys()) resize.observe(card, { box: "border-box" });
    this.lanes.set(lane, { rects, disconnect: () => { mutations.disconnect(); resize?.disconnect(); } });
    return rects;
  }

  clear(): void {
    this.lanes.forEach(({ disconnect }) => disconnect());
    this.lanes.clear();
  }
}

function getStatusDropRects(board: HTMLElement): BoardStatusDropRect[] {
  const scroller = board.querySelector<HTMLElement>("[data-workspace-board-lanes-scroller]");
  const scrollerRect = scroller?.getBoundingClientRect();
  const hasVisibleScroller = Boolean(scrollerRect && scrollerRect.width > 0 && scrollerRect.height > 0);
  return Array.from(board.querySelectorAll<HTMLElement>(STATUS_DROP_TARGET_SELECTOR)).flatMap((element) => {
    const status = element.dataset.workspaceStatus;
    if (!status) return [];
    const rect = element.getBoundingClientRect();
    const left = hasVisibleScroller ? Math.max(rect.left, scrollerRect!.left) : rect.left;
    const right = hasVisibleScroller ? Math.min(rect.right, scrollerRect!.right) : rect.right;
    const top = hasVisibleScroller ? Math.max(rect.top, scrollerRect!.top) : rect.top;
    const bottom = hasVisibleScroller ? Math.min(rect.bottom, scrollerRect!.bottom) : rect.bottom;
    if (right <= left || bottom <= top) return [];
    return [{ status, left, top, right, bottom }];
  });
}

/** The empty banner and column gaps accept sidebar drops into the nearest visible lane. */
export function getSidebarStatusDropTarget(board: HTMLElement, x: number): WorkspaceStatus | null {
  return resolveStatusDropTargetFromRects(getStatusDropRects(board), x, null, Infinity);
}

function getLaneForStatus(board: HTMLElement, status: WorkspaceStatus): HTMLElement | null {
  return Array.from(board.querySelectorAll<HTMLElement>(STATUS_DROP_TARGET_SELECTOR)).find(
    (element) => element.dataset.workspaceStatus === status,
  ) ?? null;
}

export function getCardDropTarget(board: HTMLElement, x: number, y: number, geometry?: BoardDropGeometry): BoardCardDropTarget {
  const hit = typeof document.elementFromPoint === "function" ? document.elementFromPoint(x, y) : null;
  // Never fall back to raw lane bounds underneath an element outside the board.
  if (hit && !board.contains(hit)) return { status: null, isPinDrop: false, dropIndex: 0 };
  if (hit?.closest(PIN_DROP_TARGET_SELECTOR)) return { status: null, isPinDrop: true, dropIndex: 0 };
  if (!hit) {
    const rect = board.querySelector<HTMLElement>(PIN_DROP_TARGET_SELECTOR)?.getBoundingClientRect();
    if (rect && rect.width > 0 && rect.height > 0 && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
      return { status: null, isPinDrop: true, dropIndex: 0 };
    }
  }
  const direct = hit?.closest<HTMLElement>(STATUS_DROP_TARGET_SELECTOR);
  const directStatus = direct && board.contains(direct) ? direct.dataset.workspaceStatus : undefined;
  const status = directStatus ?? resolveStatusDropTargetFromRects(getStatusDropRects(board), x, y);
  if (!status) return { status: null, isPinDrop: false, dropIndex: 0 };
  const lane = directStatus ? direct : getLaneForStatus(board, status);
  if (!lane) return { status, isPinDrop: false, dropIndex: 0 };
  const content = lane.querySelector<HTMLElement>("[data-workspace-board-lane-scroll]") ?? lane;
  const { left, top, width } = content.getBoundingClientRect();
  const cardOriginY = geometry ? top - content.scrollTop : 0;
  // Release intentionally bypasses the drag cache to validate the final layout.
  const cardRects = geometry ? geometry.rects(lane, cardOriginY) : getLaneCardDropRects(lane);
  return {
    status,
    isPinDrop: false,
    dropIndex: resolveCardDropIndexFromRects(cardRects, y - cardOriginY),
    laneRect: { left, top, width },
    cardRects,
    cardOriginY,
  };
}

function setDragDocumentStyles(enabled: boolean): void {
  document.body.style.cursor = enabled ? "grabbing" : "";
  document.body.style.userSelect = enabled ? "none" : "";
  document.documentElement.toggleAttribute(POINTER_DRAGGING_ATTR, enabled);
}

function setDraggedCardsDragging(board: HTMLElement | null, keys: readonly string[], enabled: boolean): void {
  if (!board) return;
  if (!enabled) {
    board.querySelectorAll<HTMLElement>(`[${POINTER_CARD_DRAGGING_ATTR}]`).forEach((card) => {
      card.removeAttribute(POINTER_CARD_DRAGGING_ATTR);
    });
    return;
  }
  const keySet = new Set(keys);
  for (const card of board.querySelectorAll<HTMLElement>(BOARD_CARD_SELECTOR)) {
    if (keySet.has(card.dataset.workspaceBoardCardId ?? "")) {
      card.setAttribute(POINTER_CARD_DRAGGING_ATTR, "true");
    }
  }
}

function shouldLiftDragPreview(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  if (document.documentElement.dataset.reduceEffects === "true") return false;
  return window.matchMedia("(prefers-reduced-motion: no-preference)").matches;
}

function dragPreviewTransform(x: number, y: number, lifted: boolean): string {
  const translate = `translate3d(${x}px, ${y}px, 0)`;
  return lifted ? `${translate} scale(1.018)` : translate;
}

function createDragPreview(state: DragState): HTMLElement {
  // Remove any stray preview left behind by an interrupted gesture.
  document.querySelectorAll<HTMLElement>(`[${POINTER_DRAG_PREVIEW_ATTR}]`).forEach((el) => el.remove());
  const rect = state.sourceCard.getBoundingClientRect();
  const preview = document.createElement("div");
  const clone = state.sourceCard.cloneNode(true) as HTMLElement;
  state.previewOffsetX = Math.min(Math.max(state.startX - rect.left, 0), rect.width || 120);
  state.previewOffsetY = Math.min(Math.max(state.startY - rect.top, 0), rect.height || 40);
  state.liftPreview = shouldLiftDragPreview();
  preview.setAttribute(POINTER_DRAG_PREVIEW_ATTR, "true");
  preview.setAttribute("aria-hidden", "true");
  preview.setAttribute("inert", "");
  clone.setAttribute(POINTER_DRAG_CARD_ATTR, "true");
  clone.removeAttribute("data-workspace-board-card-id");
  clone.removeAttribute(POINTER_CARD_DRAGGING_ATTR);
  clone.removeAttribute("id");
  clone.querySelectorAll<HTMLElement>("[data-workspace-board-card-id],[id]").forEach((el) => {
    el.removeAttribute("data-workspace-board-card-id");
    el.removeAttribute("id");
  });
  preview.appendChild(clone);
  if (state.worktreeKeys.length > 1) {
    preview.setAttribute(POINTER_DRAG_STACK_ATTR, "true");
    const badge = document.createElement("span");
    badge.setAttribute(POINTER_DRAG_COUNT_ATTR, "true");
    badge.textContent = String(state.worktreeKeys.length);
    preview.appendChild(badge);
  }
  preview.style.position = "fixed";
  preview.style.left = "0";
  preview.style.top = "0";
  preview.style.width = `${Math.max(180, rect.width)}px`;
  preview.style.pointerEvents = "none";
  preview.style.transformOrigin = "center center";
  preview.style.transform = dragPreviewTransform(
    state.currentX - state.previewOffsetX,
    state.currentY - state.previewOffsetY,
    state.liftPreview,
  );
  overlayRoot().appendChild(preview);
  return preview;
}

export function removeCardDropIndicator(): void {
  document.querySelector<HTMLElement>(`[${POINTER_DROP_INDICATOR_ATTR}]`)?.remove();
}

export function updateCardDropIndicator(board: HTMLElement, target: BoardCardDropTarget): void {
  if (!target.status || target.isPinDrop) {
    removeCardDropIndicator();
    return;
  }
  const lane = getLaneForStatus(board, target.status);
  if (!lane) {
    removeCardDropIndicator();
    return;
  }
  const laneRect = target.laneRect ?? lane.getBoundingClientRect();
  const cardRects = target.cardRects ?? getLaneCardDropRects(lane);
  const origin = target.cardOriginY ?? 0;
  const y = origin + resolveCardDropIndicatorY(cardRects, Math.max(0, target.dropIndex), laneRect.top - origin);
  let indicator = document.querySelector<HTMLElement>(`[${POINTER_DROP_INDICATOR_ATTR}]`);
  if (!indicator) {
    indicator = document.createElement("div");
    indicator.setAttribute(POINTER_DROP_INDICATOR_ATTR, "true");
    indicator.setAttribute("aria-hidden", "true");
    indicator.style.position = "fixed";
    indicator.style.left = "0";
    indicator.style.top = "0";
    indicator.style.pointerEvents = "none";
    overlayRoot().appendChild(indicator);
  }
  const inset = 8;
  indicator.dataset.workspaceStatus = target.status;
  indicator.style.width = `${Math.max(32, laneRect.width - inset * 2)}px`;
  indicator.style.transform = `translate3d(${laneRect.left + inset}px, ${y}px, 0)`;
  indicator.style.opacity = "1";
}

function shouldIgnoreCardPointerDown(target: Element, card: HTMLElement): boolean {
  const interactive = target.closest("input, textarea, select, [contenteditable='true'], [data-wb-no-drag='true']");
  return Boolean(interactive && card.contains(interactive));
}

export interface UseWorkspaceBoardPointerDragParams {
  open: boolean;
  boardRef: React.RefObject<HTMLDivElement | null>;
  laneScrollerRef: React.RefObject<HTMLDivElement | null>;
  selectedKeys: ReadonlySet<string>;
  orderedSelectedKeys: readonly string[];
  onDropInStatus(drop: { keys: readonly string[]; status: WorkspaceStatus; dropIndex: number }): void;
  onPinKeys(keys: readonly string[]): void;
  onShouldShowDropIndicator(keys: readonly string[], status: WorkspaceStatus): boolean;
  onDragTargetChange(status: WorkspaceStatus | null): void;
  onPinDragTargetChange(active: boolean): void;
}

export function useWorkspaceBoardPointerDrag({
  open,
  boardRef,
  laneScrollerRef,
  selectedKeys,
  orderedSelectedKeys,
  onDropInStatus,
  onPinKeys,
  onShouldShowDropIndicator,
  onDragTargetChange,
  onPinDragTargetChange,
}: UseWorkspaceBoardPointerDragParams): {
  isPointerDragActiveRef: React.MutableRefObject<boolean>;
  onCardPointerDownCapture: (event: React.PointerEvent<HTMLElement>) => void;
} {
  const dragRef = useRef<DragState | null>(null);
  const isPointerDragActiveRef = useRef(false);
  const suppressClickUntilRef = useRef(0);
  const selectedKeysRef = useRef(selectedKeys);
  const orderedSelectedKeysRef = useRef(orderedSelectedKeys);
  const dropInStatusRef = useRef(onDropInStatus);
  const pinKeysRef = useRef(onPinKeys);
  const shouldShowIndicatorRef = useRef(onShouldShowDropIndicator);
  const dragTargetChangeRef = useRef(onDragTargetChange);
  const pinTargetChangeRef = useRef(onPinDragTargetChange);

  selectedKeysRef.current = selectedKeys;
  orderedSelectedKeysRef.current = orderedSelectedKeys;
  dropInStatusRef.current = onDropInStatus;
  pinKeysRef.current = onPinKeys;
  shouldShowIndicatorRef.current = onShouldShowDropIndicator;
  dragTargetChangeRef.current = onDragTargetChange;
  pinTargetChangeRef.current = onPinDragTargetChange;

  const clearDragTarget = useCallback(() => {
    dragTargetChangeRef.current(null);
    pinTargetChangeRef.current(false);
  }, []);

  const stopPointerDrag = useCallback((commit: boolean) => {
    const state = dragRef.current;
    if (!state) return;
    let commitTarget: BoardCardDropTarget | null = null;
    let releasedOutsideBoard = false;
    if (commit && state.started && boardRef.current) {
      const board = boardRef.current;
      const hitAtRelease = typeof document.elementFromPoint === "function"
        ? document.elementFromPoint(state.currentX, state.currentY)
        : null;
      releasedOutsideBoard = hitAtRelease instanceof Element && !board.contains(hitAtRelease);
      const current = releasedOutsideBoard
        ? { status: null, isPinDrop: false, dropIndex: 0 }
        : getCardDropTarget(board, state.currentX, state.currentY);
      if (current.isPinDrop || current.status !== null) {
        commitTarget = current;
      } else if (!releasedOutsideBoard && state.latestDropTarget) {
        const latest = state.latestDropTarget;
        const dist = Math.hypot(state.currentX - latest.x, state.currentY - latest.y);
        if ((latest.target.isPinDrop || latest.target.status !== null) && dist <= COMMIT_TARGET_FALLBACK_TOLERANCE_PX) {
          commitTarget = latest.target;
        }
      }
    }
    state.geometry.clear();
    dragRef.current = null;
    if (state.frameId !== null) window.cancelAnimationFrame(state.frameId);
    setDraggedCardsDragging(boardRef.current, state.worktreeKeys, false);
    removeCardDropIndicator();
    state.preview?.remove();
    setDragDocumentStyles(false);
    clearDragTarget();

    if (!state.started) return;
    isPointerDragActiveRef.current = false;
    suppressClickUntilRef.current = releasedOutsideBoard ? 0 : performance.now() + 250;
    if (!commit || !commitTarget) return;

    if (commitTarget.isPinDrop) {
      pinKeysRef.current(state.worktreeKeys);
    } else if (commitTarget.status) {
      dropInStatusRef.current({
        keys: state.worktreeKeys,
        status: commitTarget.status,
        dropIndex: commitTarget.dropIndex,
      });
    }
  }, [boardRef, clearDragTarget]);

  const startPointerDrag = useCallback((state: DragState) => {
    state.started = true;
    isPointerDragActiveRef.current = true;
    setDraggedCardsDragging(boardRef.current, state.worktreeKeys, true);
    state.preview = createDragPreview(state);
    setDragDocumentStyles(true);
  }, [boardRef]);

  const flushFrame = useCallback(() => {
    const state = dragRef.current;
    if (!state) return;
    state.frameId = null;
    if (!state.started) return;

    state.preview?.style.setProperty(
      "transform",
      dragPreviewTransform(
        state.currentX - state.previewOffsetX,
        state.currentY - state.previewOffsetY,
        state.liftPreview,
      ),
    );

    let scrolled = false;
    const scroller = laneScrollerRef.current;
    if (scroller) {
      const rect = scroller.getBoundingClientRect();
      const before = scroller.scrollLeft;
      if (state.currentX < rect.left + EDGE_SCROLL_ZONE_PX) {
        const ratio = Math.min(1, (rect.left + EDGE_SCROLL_ZONE_PX - state.currentX) / EDGE_SCROLL_ZONE_PX);
        scroller.scrollLeft = Math.max(0, scroller.scrollLeft - Math.ceil(ratio * EDGE_SCROLL_MAX_PX));
      } else if (state.currentX > rect.right - EDGE_SCROLL_ZONE_PX) {
        const ratio = Math.min(1, (state.currentX - (rect.right - EDGE_SCROLL_ZONE_PX)) / EDGE_SCROLL_ZONE_PX);
        scroller.scrollLeft += Math.ceil(ratio * EDGE_SCROLL_MAX_PX);
      }
      if (scroller.scrollLeft !== before) scrolled = true;
    }

    const board = boardRef.current;
    if (!board) {
      clearDragTarget();
      removeCardDropIndicator();
      return;
    }
    const target = getCardDropTarget(board, state.currentX, state.currentY, state.geometry);
    state.latestDropTarget = { target, x: state.currentX, y: state.currentY };
    pinTargetChangeRef.current(target.isPinDrop);
    dragTargetChangeRef.current(target.status);
    if (target.status) {
      const lane = getLaneForStatus(board, target.status);
      const laneScroll = lane?.querySelector<HTMLElement>("[data-workspace-board-lane-scroll]");
      if (laneScroll) {
        const lr = laneScroll.getBoundingClientRect();
        const beforeTop = laneScroll.scrollTop;
        if (state.currentY < lr.top + EDGE_SCROLL_ZONE_PX) {
          const ratio = Math.min(1, (lr.top + EDGE_SCROLL_ZONE_PX - state.currentY) / EDGE_SCROLL_ZONE_PX);
          laneScroll.scrollTop = Math.max(0, laneScroll.scrollTop - Math.ceil(ratio * EDGE_SCROLL_MAX_PX));
        } else if (state.currentY > lr.bottom - EDGE_SCROLL_ZONE_PX) {
          const ratio = Math.min(1, (state.currentY - (lr.bottom - EDGE_SCROLL_ZONE_PX)) / EDGE_SCROLL_ZONE_PX);
          laneScroll.scrollTop += Math.ceil(ratio * EDGE_SCROLL_MAX_PX);
        }
        if (laneScroll.scrollTop !== beforeTop) scrolled = true;
      }
      if (shouldShowIndicatorRef.current(state.worktreeKeys, target.status)) {
        updateCardDropIndicator(board, target);
      } else {
        removeCardDropIndicator();
      }
    } else {
      removeCardDropIndicator();
    }
    // Keep scrolling smoothly while the pointer is held still in an edge zone.
    if (scrolled && dragRef.current === state && state.frameId === null) {
      state.frameId = window.requestAnimationFrame(flushFrame);
    }
  }, [boardRef, clearDragTarget, laneScrollerRef]);

  const scheduleFrame = useCallback((state: DragState) => {
    if (state.frameId !== null) return;
    state.frameId = window.requestAnimationFrame(flushFrame);
  }, [flushFrame]);

  useEffect(() => {
    if (!open) {
      stopPointerDrag(false);
      return;
    }
    const handlePointerMove = (event: PointerEvent): void => {
      const state = dragRef.current;
      if (!state || event.pointerId !== state.pointerId) return;
      state.currentX = event.clientX;
      state.currentY = event.clientY;
      const distance = Math.hypot(event.clientX - state.startX, event.clientY - state.startY);
      if (!state.started && distance >= POINTER_DRAG_THRESHOLD) {
        startPointerDrag(state);
      }
      if (!state.started) return;
      event.preventDefault();
      scheduleFrame(state);
    };
    const handlePointerUp = (event: PointerEvent): void => {
      const state = dragRef.current;
      if (!state || event.pointerId !== state.pointerId) return;
      state.currentX = event.clientX;
      state.currentY = event.clientY;
      if (state.started) event.preventDefault();
      stopPointerDrag(true);
    };
    const handlePointerCancel = (event: PointerEvent): void => {
      const state = dragRef.current;
      if (!state || event.pointerId !== state.pointerId) return;
      if (state.started) event.preventDefault();
      stopPointerDrag(false);
    };
    const handlePointerDownReset = (): void => {
      suppressClickUntilRef.current = 0;
    };
    const handleClick = (event: MouseEvent): void => {
      if (performance.now() > suppressClickUntilRef.current) return;
      const board = boardRef.current;
      if (board && event.target instanceof Node && !board.contains(event.target)) return;
      suppressClickUntilRef.current = 0;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && dragRef.current?.started) {
        event.preventDefault();
        event.stopPropagation();
        stopPointerDrag(false);
      }
    };
    const handleBlur = (): void => stopPointerDrag(false);

    document.addEventListener("pointerdown", handlePointerDownReset, true);
    document.addEventListener("pointermove", handlePointerMove, true);
    document.addEventListener("pointerup", handlePointerUp, true);
    document.addEventListener("pointercancel", handlePointerCancel, true);
    document.addEventListener("click", handleClick, true);
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("blur", handleBlur);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDownReset, true);
      document.removeEventListener("pointermove", handlePointerMove, true);
      document.removeEventListener("pointerup", handlePointerUp, true);
      document.removeEventListener("pointercancel", handlePointerCancel, true);
      document.removeEventListener("click", handleClick, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("blur", handleBlur);
      stopPointerDrag(false);
    };
  }, [open, scheduleFrame, startPointerDrag, stopPointerDrag]);

  const onCardPointerDownCapture = useCallback((event: React.PointerEvent<HTMLElement>) => {
    if (!open || dragRef.current !== null || event.button !== 0 || event.pointerType === "touch") return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const card = target.closest<HTMLElement>(BOARD_CARD_SELECTOR);
    const key = card?.dataset.workspaceBoardCardId;
    const board = boardRef.current;
    if (!card || !key || !board?.contains(card) || shouldIgnoreCardPointerDown(target, card)) return;

    const dragKeys = selectedKeysRef.current.has(key) && orderedSelectedKeysRef.current.length > 0
      ? [...orderedSelectedKeysRef.current]
      : [key];
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      currentX: event.clientX,
      currentY: event.clientY,
      worktreeKeys: dragKeys,
      sourceCard: card,
      preview: null,
      previewOffsetX: 0,
      previewOffsetY: 0,
      liftPreview: false,
      started: false,
      frameId: null,
      latestDropTarget: null,
      geometry: new BoardDropGeometry(),
    };
  }, [boardRef, open]);

  return { isPointerDragActiveRef, onCardPointerDownCapture };
}
