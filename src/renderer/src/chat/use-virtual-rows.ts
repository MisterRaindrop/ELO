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
  /** Tail space excluded from virtual spacers. With a turn index this includes the turn itself. */
  tailReservePx?: number;
  latestTurnStartIndex?: number;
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
  latestTurnStartIndex,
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
  let reserve = Number.isFinite(tailReservePx) ? Math.max(0, tailReservePx) : 0;
  if (reserve > 0 && latestTurnStartIndex !== undefined && Number.isInteger(latestTurnStartIndex)
    && latestTurnStartIndex >= 0 && latestTurnStartIndex < total) {
    // Strides include gaps. totalHeight already excludes the gap after the final row.
    const latestTurnExtent = totalHeight - offsets[latestTurnStartIndex]!;
    reserve = Math.max(0, reserve - latestTurnExtent);
  }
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

// ChatView passes [appearance, language]. Keep unknown layout inputs conservative.
function rowLayoutSignature(signature?: string): string | undefined {
  if (!signature?.startsWith("[")) return signature;
  try {
    const value = JSON.parse(signature);
    if (Array.isArray(value) && value[0] && typeof value[0] === "object") {
      const appearance = value[0];
      delete appearance.contrast;
      delete appearance.composerSpellcheck;
      delete appearance.scrollToLatestOnSend;
      if (appearance.terminal && typeof appearance.terminal === "object") {
        delete appearance.terminal.foreground;
        delete appearance.terminal.background;
      }
      return JSON.stringify(value);
    }
  } catch { /* Other callers can pass opaque signatures. */ }
  return signature;
}

function rowMargin(style: CSSStyleDeclaration): number {
  return (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
}

function watchRows(scroller: HTMLElement, column: HTMLElement) {
  const margins = new Map<HTMLElement, number | undefined>();
  // A resize delivery already carries the border-box height. Only synchronous
  // measurements without a delivered size need to read offsetHeight.
  const dirty = new Map<HTMLElement, number | undefined>();
  const skipped = new WeakSet<HTMLElement>();
  const watch = {
    scroller, column, margins, dirty, skipped,
    checkGap: true,
    targetKey: undefined as string | undefined,
    measure: () => {},
    flush: () => mutations && reconcile(mutations.takeRecords()),
    disconnect() {
      resize?.disconnect();
      mutations?.disconnect();
      column.removeEventListener("contentvisibilityautostatechange", visibilityChanged, true);
    },
  };
  const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver((entries) => {
    for (const { target, borderBoxSize } of entries) {
      if (target instanceof HTMLElement && margins.has(target)) dirty.set(target, borderBoxSize?.[0]?.blockSize);
    }
    watch.measure();
  });
  resize?.observe(scroller);
  resize?.observe(column);

  function track(node: HTMLElement) {
    if (node.dataset.row && column.contains(node)) {
      if (margins.has(node)) margins.set(node, undefined);
      else {
        resize?.observe(node, { box: "border-box" });
        const style = getComputedStyle(node);
        margins.set(node, rowMargin(style));
        // Until the browser first decides whether to render it, a new row reports its placeholder
        // height and still passes checkVisibility. Measure it once contentvisibilityautostatechange
        // says it is shown: a placeholder taken for the real height moves the window, which remounts
        // the row, and the list never settles.
        if (style.getPropertyValue("content-visibility") === "auto") skipped.add(node);
      }
      dirty.set(node, undefined);
    } else if (margins.delete(node)) {
      resize?.unobserve(node);
      dirty.delete(node);
      skipped.delete(node);
    }
  }
  function reconcile(records: MutationRecord[]) {
    for (const record of records) {
      const element = record.target instanceof HTMLElement ? record.target : record.target.parentElement;
      if (!element) continue;
      if (record.type === "attributes") {
        if (element === column) watch.checkGap = true;
        else if (record.attributeName === "data-row" || margins.has(element)) track(element);
        continue;
      }
      // A token, code decoration or child component update cannot change the row list.
      const row = element.closest<HTMLElement>("[data-row]");
      if (row) {
        if (!resize) dirty.set(row, undefined);
        continue;
      }
      for (const node of [...record.removedNodes, ...record.addedNodes]) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.dataset.row) track(node);
        else node.querySelectorAll<HTMLElement>("[data-row]").forEach(track);
      }
    }
  }
  function visibilityChanged(event: Event) {
    const node = event.target;
    if (!(node instanceof HTMLElement) || !margins.has(node)) return;
    if ((event as ContentVisibilityAutoStateChangeEvent).skipped) {
      skipped.add(node);
    } else {
      skipped.delete(node);
      dirty.set(node, undefined);
      watch.measure();
    }
  }
  const mutations = typeof MutationObserver === "undefined" ? undefined : new MutationObserver((records) => {
    reconcile(records);
    if (dirty.size || watch.checkGap) watch.measure();
  });
  mutations?.observe(column, {
    childList: true, subtree: true, characterData: !resize, attributeFilter: ["data-row", "class", "style"],
  });
  column.addEventListener("contentvisibilityautostatechange", visibilityChanged, true);
  column.querySelectorAll<HTMLElement>("[data-row]").forEach(track);
  return watch;
}

export function useVirtualRows(
  keys: readonly string[],
  scrollerRef: RefObject<HTMLElement | null>,
  columnRef: RefObject<HTMLElement | null>,
  { visible, pinTail, targetKey, layoutSignature, resetKey, tailReservePx = 0, latestTurnStartIndex, latestTurnKey, anchorKey }: TailOptions & {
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
  const layout = useMemo(() => rowLayoutSignature(layoutSignature), [layoutSignature]);
  const watcher = useRef<ReturnType<typeof watchRows> | undefined>(undefined);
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

  useLayoutEffect(() => () => {
    watcher.current?.disconnect();
    watcher.current = undefined;
  }, []);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const column = columnRef.current;
    if (!visible || watcher.current?.scroller !== scroller || watcher.current?.column !== column) {
      watcher.current?.disconnect();
      watcher.current = undefined;
    }
    if (!visible || !scroller || !column) return;
    const watch = watcher.current ??= watchRows(scroller, column);
    if (watch.targetKey !== targetKey) {
      watch.targetKey = targetKey;
      if (targetKey) {
        for (const node of watch.margins.keys()) if (node.dataset.row === targetKey) watch.dirty.set(node, undefined);
      }
    }
    watch.measure = () => {
      if (watcher.current !== watch) return;
      // Include mounts and removals from this commit even before mutation delivery.
      watch.flush();
      const vh = scroller.clientHeight;
      if (vh <= 0) return;
      lastMeasuredViewportHeight = vh;
      if (Math.abs(vh - metrics.viewportHeight) >= 8) {
        setMetrics({ scrollTop: scroller.scrollTop, viewportHeight: vh });
      }
      const width = scroller.clientWidth;
      if (width <= 0) return;

      const signature = JSON.stringify([resetKey, layout, width, column.clientWidth]);
      let changed = measuredLayout.current !== signature;
      if (changed || watch.checkGap) {
        watch.checkGap = false;
        const gap = parseFloat(getComputedStyle(column).rowGap) || 0;
        changed ||= gap !== rowGap.current;
        rowGap.current = gap;
      }
      if (changed) {
        measuredLayout.current = signature;
        heightsRef.current.clear();
        for (const node of watch.margins.keys()) {
          watch.margins.set(node, undefined);
          watch.dirty.set(node, undefined);
        }
      }
      for (const [node, observedHeight] of watch.dirty) {
        const id = node.dataset.row;
        if (!id || !rowIndexByKey.has(id) || watch.skipped.has(node)
          || node.checkVisibility?.({ contentVisibilityAuto: true }) === false) continue;
        const height = observedHeight === undefined ? node.offsetHeight : Math.round(observedHeight);
        if (height <= 0) continue;
        let margin = watch.margins.get(node);
        if (margin === undefined) {
          margin = rowMargin(getComputedStyle(node));
          watch.margins.set(node, margin);
        }
        const h = height + margin + rowGap.current;
        if (h > 0 && Math.abs((heightsRef.current.get(id) ?? 0) - h) >= 0.5) {
          heightsRef.current.set(id, h);
          changed = true;
        }
      }
      watch.dirty.clear();
      if (changed) setMeasureVersion((v) => v + 1);
    };
    watch.measure();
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
    latestTurnStartIndex,
    latestTurnKey,
    anchorKey,
    rowGap: rowGap.current,
  }, offsets, rowIndexByKey), [keys, offsets, rowIndexByKey, metrics, pinTail, targetKey, tailReservePx, latestTurnStartIndex, latestTurnKey, anchorKey]);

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
