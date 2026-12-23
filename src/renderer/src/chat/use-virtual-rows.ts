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

export interface ComputeVirtualWindowInput {
  keys: readonly string[];
  heights: ReadonlyMap<string, number>;
  scrollTop: number;
  viewportHeight: number;
  estimatedRowHeight?: number;
  threshold?: number;
  overscan?: number;
  /** Keep the final rows rendered when sticky to the bottom so streaming tails never flicker. */
  pinTail?: boolean;
  /** Mount a paging anchor or citation before the DOM scroll position is updated. */
  targetKey?: string;
}

/**
 * Pure O(N) prefix-sum + O(log N) binary-search variable-height window calculator.
 * Automatically disables virtualization for small lists or 0-height headless test containers.
 */
export function computeVirtualWindow({
  keys,
  heights,
  scrollTop,
  viewportHeight,
  estimatedRowHeight = DEFAULT_ESTIMATED_ROW_HEIGHT,
  threshold = VIRTUALIZE_ROW_THRESHOLD,
  overscan = VIRTUAL_OVERSCAN,
  pinTail = false,
  targetKey,
}: ComputeVirtualWindowInput): VirtualWindow {
  const total = keys.length;
  if (total <= threshold || viewportHeight <= 0) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: total,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
    };
  }

  const offsets = new Float64Array(total + 1);
  for (let i = 0; i < total; i += 1) {
    const measured = heights.get(keys[i]!);
    offsets[i + 1] = offsets[i]! + (measured && measured > 0 ? measured : estimatedRowHeight);
  }
  const totalHeight = offsets[total]!;
  const target = targetKey === undefined ? -1 : keys.indexOf(targetKey);
  const bottom = Math.max(0, totalHeight - viewportHeight);
  const requested = target >= 0 ? offsets[target]! : pinTail ? bottom : scrollTop;
  const clampedScroll = Math.max(0, Math.min(requested, bottom));
  const viewBottom = clampedScroll + viewportHeight;

  // Binary search first index whose bottom exceeds clampedScroll.
  let lo = 0;
  let hi = total;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1]! <= clampedScroll) lo = mid + 1;
    else hi = mid;
  }
  const startIndex = Math.max(0, lo - overscan);

  // Binary search first index whose top exceeds viewBottom.
  lo = startIndex;
  hi = total;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! < viewBottom) lo = mid + 1;
    else hi = mid;
  }
  const endIndex = Math.min(total, lo + overscan);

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
  return 0;
}

export function useVirtualRows(
  keys: readonly string[],
  scrollerRef: RefObject<HTMLElement | null>,
  columnRef: RefObject<HTMLElement | null>,
  pinTail: boolean,
  targetKey?: string,
): {
  window: VirtualWindow;
  onScrollMetrics: (scrollTop: number, viewportHeight: number) => void;
} {
  const heightsRef = useRef<Map<string, number>>(new Map());
  const [metrics, setMetrics] = useState<{ scrollTop: number; viewportHeight: number }>(() => ({
    scrollTop: 0,
    viewportHeight: initialViewportHeight(),
  }));
  const [measureVersion, setMeasureVersion] = useState(0);

  // Prune stale keys from height cache so memory never grows across conversations.
  useLayoutEffect(() => {
    const valid = new Set(keys);
    for (const key of heightsRef.current.keys()) {
      if (!valid.has(key)) heightsRef.current.delete(key);
    }
  }, [keys]);

  const onScrollMetrics = useCallback((scrollTop: number, viewportHeight: number) => {
    if (viewportHeight > 0) lastMeasuredViewportHeight = viewportHeight;
    setMetrics((prev) => {
      if (
        Math.abs(prev.scrollTop - scrollTop) < 24
        && Math.abs(prev.viewportHeight - viewportHeight) < 8
      ) {
        return prev;
      }
      return { scrollTop, viewportHeight };
    });
  }, []);

  // Measure rendered rows & viewport height after paint.
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const column = columnRef.current;
    if (!scroller || !column) return;

    const vh = scroller.clientHeight;
    if (vh > 0) {
      lastMeasuredViewportHeight = vh;
      if (Math.abs(vh - metrics.viewportHeight) >= 8) {
        setMetrics({ scrollTop: scroller.scrollTop, viewportHeight: vh });
      }
    } else if (metrics.viewportHeight !== 0) {
      // Headless / 0-height containers (e.g. jsdom tests) fall back to unvirtualized rendering.
      setMetrics((prev) => (prev.viewportHeight === 0 ? prev : { ...prev, viewportHeight: 0 }));
      return;
    }
    if (keys.length <= VIRTUALIZE_ROW_THRESHOLD || vh <= 0) return;

    let changed = false;
    const nodes = column.querySelectorAll<HTMLElement>("[data-row]");
    for (const node of nodes) {
      const id = node.dataset.row;
      if (!id) continue;
      const h = node.offsetHeight;
      if (h > 0 && Math.abs((heightsRef.current.get(id) ?? 0) - h) >= 4) {
        heightsRef.current.set(id, h);
        changed = true;
      }
    }
    if (changed) setMeasureVersion((v) => v + 1);
  });

  const virtualWindow = useMemo(
    () => computeVirtualWindow({
      keys,
      heights: heightsRef.current,
      scrollTop: metrics.scrollTop,
      viewportHeight: metrics.viewportHeight,
      pinTail,
      targetKey,
    }),
    // measureVersion intentionally invalidates height reads.
    [keys, metrics.scrollTop, metrics.viewportHeight, pinTail, targetKey, measureVersion],
  );

  return { window: virtualWindow, onScrollMetrics };
}
