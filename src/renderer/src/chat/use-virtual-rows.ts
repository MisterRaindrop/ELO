import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";

export const DEFAULT_ESTIMATED_ROW_HEIGHT = 96;
export const VIRTUALIZE_ROW_THRESHOLD = 40;
export const VIRTUAL_OVERSCAN = 8;

export interface VirtualWindow {
  virtualized: boolean;
  startIndex: number;
  endIndex: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
}

interface TailOptions {
  /** Independent whitespace after the last row, excluded from virtual spacers. */
  tailReservePx?: number;
  /** Keep the start of a short latest turn mounted at the tail. */
  latestTurnKey?: string;
  /** Alias for latestTurnKey. */
  anchorKey?: string;
}

export interface ComputeVirtualWindowInput extends TailOptions {
  keys: readonly string[];
  heights: ReadonlyMap<string, number>;
  scrollTop: number;
  viewportHeight: number;
  estimatedRowHeight?: number;
  /** Row strides in heights and estimatedRowHeight already include this gap. */
  rowGap?: number;
  threshold?: number;
  overscan?: number;
  /** Keep the final rows rendered when sticky to the bottom so streaming tails never flicker. */
  pinTail?: boolean;
  /** Mount a paging anchor or citation before the DOM scroll position is updated. */
  targetKey?: string;
}

/**
 * Pure O(N) prefix-sum + O(log N) binary-search variable-height window calculator.
 * Only small lists can bypass virtualization. Layout may be unavailable during a tab switch.
 */
export function computeVirtualWindow(input: ComputeVirtualWindowInput): VirtualWindow {
  return windowFromOffsets(input, buildOffsets(input));
}

function buildOffsets({ keys, heights, estimatedRowHeight = DEFAULT_ESTIMATED_ROW_HEIGHT }: Pick<ComputeVirtualWindowInput, "keys" | "heights" | "estimatedRowHeight">) {
  const total = keys.length;
  const offsets = new Float64Array(total + 1);
  for (let i = 0; i < total; i += 1) {
    const measured = heights.get(keys[i]!);
    offsets[i + 1] = offsets[i]! + (measured && measured > 0 ? measured : estimatedRowHeight);
  }
  return offsets;
}

function firstIntersectingRow(offsets: Float64Array, offset: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1]! <= offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function contentHeight(offsets: Float64Array, rowGap = 0): number {
  return Math.max(0, offsets[offsets.length - 1]! - rowGap);
}

function windowFromOffsets({
  keys,
  scrollTop,
  viewportHeight,
  threshold = VIRTUALIZE_ROW_THRESHOLD,
  overscan = VIRTUAL_OVERSCAN,
  pinTail = false,
  targetKey,
  tailReservePx = 0,
  anchorKey,
  latestTurnKey = anchorKey,
  rowGap,
}: ComputeVirtualWindowInput, offsets: Float64Array, rowIndexByKey?: ReadonlyMap<string, number>): VirtualWindow {
  const total = keys.length;
  if (total <= threshold) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: total,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
    };
  }
  if (viewportHeight <= 0) viewportHeight = DEFAULT_ESTIMATED_ROW_HEIGHT;

  const totalHeight = contentHeight(offsets, rowGap);
  const indexOf = (key: string) => rowIndexByKey ? rowIndexByKey.get(key) ?? -1 : keys.indexOf(key);
  const target = targetKey === undefined ? -1 : indexOf(targetKey);
  const reserve = Number.isFinite(tailReservePx) ? Math.max(0, tailReservePx) : 0;
  const bottom = Math.max(0, totalHeight + reserve - viewportHeight);
  const requested = target >= 0 ? offsets[target]! : pinTail ? bottom : scrollTop;
  const clampedScroll = Math.max(0, Math.min(requested, bottom));
  const viewBottom = Math.min(totalHeight, clampedScroll + viewportHeight);

  // A viewport entirely inside the reserve still needs a real row before overscan.
  const first = clampedScroll >= totalHeight ? total - 1 : firstIntersectingRow(offsets, clampedScroll);
  let startIndex = Math.max(0, first - overscan);

  // Binary search first index whose top reaches viewBottom.
  let lo = startIndex;
  let hi = total;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! < viewBottom) lo = mid + 1;
    else hi = mid;
  }
  const endIndex = Math.min(total, lo + overscan);

  // A long streaming turn must stay virtualizable once it exceeds one viewport.
  if (endIndex === total && latestTurnKey !== undefined) {
    const anchor = indexOf(latestTurnKey);
    if (anchor >= 0 && anchor < startIndex && totalHeight - offsets[anchor]! <= viewportHeight) {
      startIndex = anchor;
    }
  }

  return {
    virtualized: true,
    startIndex,
    endIndex,
    topSpacerPx: Math.round(offsets[startIndex]!),
    bottomSpacerPx: Math.round(Math.max(0, totalHeight - offsets[endIndex]!)),
  };
}

let lastMeasuredViewportHeight = 0;

function initialViewportHeight(): number {
  if (lastMeasuredViewportHeight > 0) return lastMeasuredViewportHeight;
  if (typeof window !== "undefined" && window.innerHeight > 0) {
    return Math.max(320, Math.round(window.innerHeight * 0.7));
  }
  return 320;
}

export function useVirtualRows(
  keys: readonly string[],
  scrollerRef: RefObject<HTMLElement | null>,
  columnRef: RefObject<HTMLElement | null>,
  { visible, pinTail, targetKey, layoutSignature, resetKey, tailReservePx = 0, latestTurnKey, anchorKey }: TailOptions & {
    visible: boolean;
    pinTail: boolean;
    targetKey?: string;
    layoutSignature?: string;
    resetKey?: string;
  },
): {
  window: VirtualWindow;
  /** Measured and estimated rows including margins and only the gaps between rows. */
  totalHeight: number;
  rowIndexByKey: ReadonlyMap<string, number>;
  getRowOffset: (key: string) => number | undefined;
  /** Clamps to the nearest row, or -1 for an empty list. */
  findIndexAtOffset: (offsetPx: number) => number;
  rowGap: number;
  onScrollMetrics: (scrollTop: number, viewportHeight: number) => void;
} {
  const rowGap = useRef(0);
  const measuredLayout = useRef<string | undefined>(undefined);
  const heightsRef = useRef<Map<string, number>>(new Map());
  const [metrics, setMetrics] = useState<{ scrollTop: number; viewportHeight: number }>(() => ({
    scrollTop: 0,
    viewportHeight: initialViewportHeight(),
  }));
  const [measureVersion, setMeasureVersion] = useState(0);

  const rowIndexByKey = useMemo(() => new Map(keys.map((key, index) => [key, index])), [keys]);

  // Prune stale keys from height cache so memory never grows across conversations.
  useLayoutEffect(() => {
    for (const key of heightsRef.current.keys()) {
      if (!rowIndexByKey.has(key)) heightsRef.current.delete(key);
    }
  }, [rowIndexByKey]);

  const onScrollMetrics = useCallback((scrollTop: number, viewportHeight: number) => {
    if (!visible || viewportHeight <= 0) return;
    lastMeasuredViewportHeight = viewportHeight;
    setMetrics((prev) => {
      if (
        Math.abs(prev.scrollTop - scrollTop) < 24
        && Math.abs(prev.viewportHeight - viewportHeight) < 8
      ) {
        return prev;
      }
      return { scrollTop, viewportHeight };
    });
  }, [visible]);

  // Split-pane resizes can occur without a React render.
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!visible || !scroller || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (scroller.clientWidth > 0 && scroller.clientHeight > 0) setMeasureVersion((v) => v + 1);
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [visible, scrollerRef]);

  // A hidden tab reports zero geometry. Keep its last measured window, including scrollTop.
  useLayoutEffect(() => {
    if (!visible) return;
    const scroller = scrollerRef.current;
    const column = columnRef.current;
    if (!scroller || !column) return;

    const vh = scroller.clientHeight;
    if (vh <= 0) return;
    lastMeasuredViewportHeight = vh;
    if (Math.abs(vh - metrics.viewportHeight) >= 8) {
      setMetrics({ scrollTop: scroller.scrollTop, viewportHeight: vh });
    }
    if (scroller.clientWidth <= 0) return;

    const gap = parseFloat(getComputedStyle(column).rowGap) || 0;
    const signature = JSON.stringify([resetKey, layoutSignature, scroller.clientWidth, column.clientWidth, gap]);
    let changed = measuredLayout.current !== signature;
    if (changed) {
      measuredLayout.current = signature;
      rowGap.current = gap;
      heightsRef.current.clear();
    }
    const nodes = column.querySelectorAll<HTMLElement>("[data-row]");
    for (const node of nodes) {
      const id = node.dataset.row;
      if (!id) continue;
      const height = node.offsetHeight;
      if (height <= 0) continue;
      const style = getComputedStyle(node);
      const h = height + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0) + gap;
      if (h > 0 && Math.abs((heightsRef.current.get(id) ?? 0) - h) >= 0.5) {
        heightsRef.current.set(id, h);
        changed = true;
      }
    }
    if (changed) setMeasureVersion((v) => v + 1);
  });

  // Scroll metrics only change the window. Rebuild the shared prefix sums on layout changes.
  const offsets = useMemo(() => buildOffsets({
    keys, heights: heightsRef.current,
  }), [keys, measureVersion]);
  const getRowOffset = useCallback((key: string) => {
    const index = rowIndexByKey.get(key);
    return index === undefined ? undefined : offsets[index];
  }, [rowIndexByKey, offsets]);
  const findIndexAtOffset = useCallback((offsetPx: number) =>
    Math.min(keys.length - 1, firstIntersectingRow(offsets, offsetPx)), [keys, offsets]);

  const virtualWindow = useMemo(() => windowFromOffsets({
    keys, heights: heightsRef.current,
    scrollTop: metrics.scrollTop,
    viewportHeight: metrics.viewportHeight,
    pinTail,
    targetKey,
    tailReservePx,
    latestTurnKey,
    anchorKey,
    rowGap: rowGap.current,
  }, offsets, rowIndexByKey), [keys, offsets, rowIndexByKey, metrics, pinTail, targetKey, tailReservePx, latestTurnKey, anchorKey]);

  return {
    window: virtualWindow,
    totalHeight: contentHeight(offsets, rowGap.current),
    rowGap: rowGap.current,
    onScrollMetrics,
    rowIndexByKey,
    getRowOffset,
    findIndexAtOffset,
  };
}
