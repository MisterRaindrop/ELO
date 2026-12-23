// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Column width resizing (pointer drag + keyboard arrows) and Shift+wheel horizontal scrolling.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type React from "react";
import {
  WORKSPACE_BOARD_COLUMN_WIDTH_STEP,
  clampWorkspaceBoardColumnWidth,
} from "../../../shared/worktrees";

export function useWorkspaceBoardColumnResize(
  committedWidth: number,
  onCommitWidth: (width: number) => void,
  open = true,
): {
  columnWidth: number;
  isResizingColumn: boolean;
  onColumnResizeStart: (event: React.PointerEvent<HTMLElement>, columnIndex?: number) => void;
  onColumnResizeKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
} {
  const nextCommitted = clampWorkspaceBoardColumnWidth(committedWidth);
  const [columnWidth, setColumnWidth] = useState(nextCommitted);
  const [isResizingColumn, setIsResizingColumn] = useState(false);
  const committedWidthRef = useRef(nextCommitted);
  const commitWidthRef = useRef(onCommitWidth);
  const resizingRef = useRef(false);
  const pointerIdRef = useRef<number | null>(null);
  const columnMultiplierRef = useRef(1);
  const prevBodyStyleRef = useRef<{ cursor: string; userSelect: string } | null>(null);
  const startXRef = useRef(0);
  const startWidthRef = useRef(columnWidth);
  const draftWidthRef = useRef(columnWidth);
  const frameRef = useRef<number | null>(null);

  commitWidthRef.current = onCommitWidth;

  useLayoutEffect(() => {
    committedWidthRef.current = nextCommitted;
    if (!resizingRef.current) {
      draftWidthRef.current = nextCommitted;
      setColumnWidth(nextCommitted);
    }
  }, [nextCommitted]);

  const resetDocumentStyles = useCallback(() => {
    if (prevBodyStyleRef.current) {
      document.body.style.cursor = prevBodyStyleRef.current.cursor;
      document.body.style.userSelect = prevBodyStyleRef.current.userSelect;
      prevBodyStyleRef.current = null;
    }
  }, []);

  const publishDraftWidth = useCallback((width: number) => {
    const clamped = clampWorkspaceBoardColumnWidth(width);
    if (clamped === draftWidthRef.current) return;
    draftWidthRef.current = clamped;
    if (frameRef.current !== null) return;
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null;
      setColumnWidth(draftWidthRef.current);
    });
  }, []);

  const commitDraftWidth = useCallback(() => {
    const clamped = clampWorkspaceBoardColumnWidth(draftWidthRef.current);
    setColumnWidth(clamped);
    if (clamped !== committedWidthRef.current) {
      committedWidthRef.current = clamped;
      commitWidthRef.current(clamped);
    }
  }, []);

  const endResize = useCallback((commit: boolean) => {
    if (!resizingRef.current) return;
    resizingRef.current = false;
    pointerIdRef.current = null;
    setIsResizingColumn(false);
    if (frameRef.current !== null) {
      window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    resetDocumentStyles();
    if (commit) {
      commitDraftWidth();
    } else {
      draftWidthRef.current = committedWidthRef.current;
      setColumnWidth(committedWidthRef.current);
    }
  }, [commitDraftWidth, resetDocumentStyles]);

  useEffect(() => {
    if (!open) {
      endResize(false);
      return;
    }
    const handleMove = (event: PointerEvent): void => {
      if (!resizingRef.current || event.pointerId !== pointerIdRef.current) return;
      publishDraftWidth(startWidthRef.current + (event.clientX - startXRef.current) / columnMultiplierRef.current);
    };
    const handleUp = (event: PointerEvent): void => {
      if (!resizingRef.current || event.pointerId !== pointerIdRef.current) return;
      draftWidthRef.current = clampWorkspaceBoardColumnWidth(
        startWidthRef.current + (event.clientX - startXRef.current) / columnMultiplierRef.current,
      );
      endResize(true);
    };
    const handleCancel = (event: PointerEvent): void => {
      if (!resizingRef.current || event.pointerId !== pointerIdRef.current) return;
      endResize(false);
    };
    const handleBlur = (): void => endResize(false);
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleCancel);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleCancel);
      window.removeEventListener("blur", handleBlur);
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
      resizingRef.current = false;
      pointerIdRef.current = null;
      resetDocumentStyles();
    };
  }, [endResize, open, publishDraftWidth, resetDocumentStyles]);

  const onColumnResizeStart = useCallback((event: React.PointerEvent<HTMLElement>, columnIndex = 0) => {
    if (event.button !== 0 || resizingRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    resizingRef.current = true;
    pointerIdRef.current = event.pointerId;
    columnMultiplierRef.current = Math.max(1, columnIndex + 1);
    setIsResizingColumn(true);
    startXRef.current = event.clientX;
    startWidthRef.current = draftWidthRef.current;
    prevBodyStyleRef.current = {
      cursor: document.body.style.cursor,
      userSelect: document.body.style.userSelect,
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, []);

  const onColumnResizeKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    event.stopPropagation();
    const direction = event.key === "ArrowRight" ? 1 : -1;
    const step = WORKSPACE_BOARD_COLUMN_WIDTH_STEP * (event.shiftKey ? 2 : 1);
    publishDraftWidth(draftWidthRef.current + direction * step);
    if (frameRef.current !== null) {
      window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    commitDraftWidth();
  }, [commitDraftWidth, publishDraftWidth]);

  return { columnWidth, isResizingColumn, onColumnResizeStart, onColumnResizeKeyDown };
}

export function useWorkspaceBoardShiftWheelScroll(
  boardRef: React.RefObject<HTMLDivElement | null>,
  laneScrollerRef: React.RefObject<HTMLDivElement | null>,
  open: boolean,
): void {
  useEffect(() => {
    if (!open) return;
    const board = boardRef.current;
    if (!board) return;
    const handleWheel = (event: WheelEvent): void => {
      if (!event.shiftKey) return;
      const scroller = laneScrollerRef.current;
      if (!scroller) return;
      const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (delta === 0) return;
      const maxScroll = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
      if (maxScroll === 0) return;
      event.preventDefault();
      scroller.scrollLeft = Math.min(maxScroll, Math.max(0, scroller.scrollLeft + delta));
    };
    board.addEventListener("wheel", handleWheel, { passive: false });
    return () => board.removeEventListener("wheel", handleWheel);
  }, [boardRef, laneScrollerRef, open]);
}
