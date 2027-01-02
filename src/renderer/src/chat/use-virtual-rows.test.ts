// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeVirtualWindow, useVirtualRows, VIRTUAL_OVERSCAN } from "./use-virtual-rows";

describe("computeVirtualWindow", () => {
  it.each([5, 40, 41, 200])("keeps real rows mounted in reserved space with %i rows", (count) => {
    const keys = Array.from({ length: count }, (_, i) => String(i));
    const input = {
      keys,
      heights: new Map(),
      estimatedRowHeight: 50,
      viewportHeight: 500,
      tailReservePx: 1500,
      overscan: 2,
    };
    for (const scrollTop of [count * 50, count * 50 + 500, 1e6]) {
      expect(computeVirtualWindow({ ...input, scrollTop })).toEqual({
        virtualized: count > 40,
        startIndex: count > 40 ? count - 3 : 0,
        endIndex: count,
        topSpacerPx: count > 40 ? (count - 3) * 50 : 0,
        bottomSpacerPx: 0,
      });
      const anchored = computeVirtualWindow({ ...input, scrollTop, latestTurnKey: keys[count - 5] });
      expect(anchored.startIndex).toBe(count > 40 ? count - 5 : 0);
      expect(anchored.endIndex).toBe(count);
      expect(anchored.topSpacerPx).toBe(anchored.startIndex * 50);
    }
  });

  it("clamps pinTail to the physical bottom and never drops the final row with zero overscan", () => {
    const input = {
      keys: Array.from({ length: 200 }, (_, i) => String(i)),
      heights: new Map(),
      estimatedRowHeight: 100,
      viewportHeight: 500,
      scrollTop: 0,
      pinTail: true,
      overscan: 0,
    };
    expect(computeVirtualWindow({ ...input, tailReservePx: 300 }).startIndex).toBe(198);
    for (const tailReservePx of [500, 1500]) {
      expect(computeVirtualWindow({ ...input, tailReservePx })).toMatchObject({
        startIndex: 199, endIndex: 200, bottomSpacerPx: 0,
      });
    }
    for (const tailReservePx of [-100, NaN, Infinity]) {
      expect(computeVirtualWindow({ ...input, tailReservePx })).toEqual(computeVirtualWindow(input));
    }
  });

  it("reserves only the short turn deficit, counting inter-row gaps once", () => {
    const input = {
      keys: Array.from({ length: 41 }, (_, i) => String(i)),
      heights: new Map([["39", 100], ["40", 60]]),
      estimatedRowHeight: 100,
      rowGap: 10,
      viewportHeight: 500,
      scrollTop: 0,
      pinTail: true,
      overscan: 0,
      tailReservePx: 400,
    };
    // The final two rows occupy 90 + 10 + 50. Only 250px of whitespace remains.
    expect(computeVirtualWindow({ ...input, latestTurnStartIndex: 39 })).toEqual(
      computeVirtualWindow({ ...input, tailReservePx: 250 }),
    );
    expect(computeVirtualWindow({ ...input, latestTurnStartIndex: 39 }).topSpacerPx).toBe(3800);
    expect(computeVirtualWindow({ ...input, latestTurnStartIndex: 39, tailReservePx: 399 }).topSpacerPx).toBe(3700);
    for (const latestTurnStartIndex of [-1, 41, 39.5, NaN]) {
      expect(computeVirtualWindow({ ...input, latestTurnStartIndex })).toEqual(computeVirtualWindow(input));
    }
  });

  it("prioritizes a history jump and releases a missing or long turn anchor", () => {
    const input = {
      keys: Array.from({ length: 200 }, (_, i) => String(i)),
      heights: new Map(),
      estimatedRowHeight: 100,
      viewportHeight: 500,
      scrollTop: 20500,
      tailReservePx: 1000,
      pinTail: true,
      overscan: 1,
      latestTurnKey: "195",
    };
    expect(computeVirtualWindow(input).startIndex).toBe(195);
    expect(computeVirtualWindow({ ...input, targetKey: "12" })).toEqual({
      virtualized: true, startIndex: 11, endIndex: 18, topSpacerPx: 1100, bottomSpacerPx: 18200,
    });
    for (const latestTurnKey of ["missing", "0"]) {
      expect(computeVirtualWindow({ ...input, latestTurnKey }).startIndex).toBe(198);
    }
  });

  it("excludes both the final gap and reserve from unmounted row heights", () => {
    const input = {
      keys: Array.from({ length: 41 }, (_, i) => String(i)),
      heights: new Map([["40", 60]]),
      estimatedRowHeight: 100,
      rowGap: 10,
      viewportHeight: 500,
      scrollTop: 0,
      tailReservePx: 450,
      overscan: 0,
    };
    expect(computeVirtualWindow(input).bottomSpacerPx).toBe(4050 - 500);
    expect(computeVirtualWindow({ ...input, pinTail: true })).toMatchObject({
      startIndex: 40, endIndex: 41, topSpacerPx: 4000, bottomSpacerPx: 0,
    });
  });

  it("bypasses virtualization only below the threshold, even before layout", () => {
    const smallKeys = Array.from({ length: 20 }, (_, i) => `r-${i}`);
    expect(computeVirtualWindow({
      keys: smallKeys,
      heights: new Map(),
      scrollTop: 500,
      viewportHeight: 600,
    })).toEqual({
      virtualized: false,
      startIndex: 0,
      endIndex: 20,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
    });

    const largeKeys = Array.from({ length: 200 }, (_, i) => `r-${i}`);
    const win = computeVirtualWindow({
      keys: largeKeys,
      heights: new Map(),
      scrollTop: 0,
      viewportHeight: 0,
    });
    expect(win.virtualized).toBe(true);
    expect(win.endIndex).toBeLessThan(20);
  });

  it("windows a 500-row conversation to only visible rows plus overscan with exact spacers", () => {
    const keys = Array.from({ length: 500 }, (_, i) => `r-${i}`);
    const heights = new Map<string, number>();
    for (let i = 0; i < 500; i += 1) heights.set(`r-${i}`, i % 2 === 0 ? 80 : 120);

    const win = computeVirtualWindow({
      keys,
      heights,
      scrollTop: 10_000,
      viewportHeight: 600,
      overscan: 4,
    });

    expect(win.virtualized).toBe(true);
    expect(win.endIndex - win.startIndex).toBeLessThan(20);
    expect(win.topSpacerPx).toBeGreaterThan(9_000);
    expect(win.bottomSpacerPx).toBeGreaterThan(35_000);
  });

  it("keeps the streaming tail rendered when pinTail is true", () => {
    const keys = Array.from({ length: 300 }, (_, i) => `r-${i}`);
    const win = computeVirtualWindow({
      keys,
      heights: new Map(),
      scrollTop: 0, // Scroll metrics still reflect the previous window on first render.
      viewportHeight: 600,
      overscan: 6,
      pinTail: true,
    });

    expect(win.virtualized).toBe(true);
    expect(win.endIndex).toBe(300);
    expect(win.bottomSpacerPx).toBe(0);
    expect(win.endIndex - win.startIndex).toBeLessThanOrEqual(24);
  });
});

describe("useVirtualRows measurements", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function measuredRows() {
    const scroller = document.createElement("div");
    const column = document.createElement("div");
    scroller.append(column);
    let width = 600;
    Object.defineProperties(scroller, { clientHeight: { value: 400 }, clientWidth: { get: () => width } });
    const add = (id: string, height: number) => {
      const node = document.createElement("div");
      node.dataset.row = id;
      node.style.margin = "2px 0 3px";
      const read = vi.fn(() => height);
      Object.defineProperty(node, "offsetHeight", { get: read });
      column.append(node);
      return { node, read };
    };
    const a = add("a", 40);
    const b = add("b", 70);
    let notify: (node: Element, height?: number) => void;
    const observe = vi.fn();
    const unobserve = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) {
        notify = (target, blockSize) => act(() => {
          const borderBoxSize = blockSize === undefined ? [] : [{ blockSize, inlineSize: width }];
          callback([{
            target, borderBoxSize, contentBoxSize: [], contentRect: new DOMRect(), devicePixelContentBoxSize: [],
          }], this);
        });
      }
      observe = observe;
      unobserve = unobserve;
      disconnect = disconnect;
    });
    const style = vi.spyOn(window, "getComputedStyle");
    const scan = vi.spyOn(column, "querySelectorAll");
    const view = renderHook(({ size = 14, contrast = 100, language = "en", targetKey }: {
      size?: number; contrast?: number; language?: string; targetKey?: string;
    }) => useVirtualRows(["a", "b", "c"], { current: scroller }, { current: column }, {
      visible: true, pinTail: true, targetKey, layoutSignature: JSON.stringify([{ fontSize: size, contrast }, language]),
    }), { initialProps: {} });
    return { ...view, a, b, add, notify: notify!, scan, style, unobserve, disconnect, resize: () => { width -= 100; notify(scroller); } };
  }

  it("measures only new and resized rows and reuses margins across token and contrast changes", () => {
    const { a, b, add, result, rerender, unmount, notify, scan, style, unobserve, disconnect } = measuredRows();
    expect(result.current.getRowOffset("c")).toBe(120);
    style.mockClear();
    for (let i = 0; i < 10; i++) {
      b.node.textContent = String(i);
      rerender({ contrast: 100 + i });
    }
    expect(scan).toHaveBeenCalledTimes(1);
    expect(a.read).toHaveBeenCalledTimes(1);
    expect(b.read).toHaveBeenCalledTimes(1);
    notify(b.node, 100);
    expect(result.current.getRowOffset("c")).toBe(150);
    expect(a.read).toHaveBeenCalledTimes(1);
    expect(b.read).toHaveBeenCalledTimes(1);
    expect(style).not.toHaveBeenCalled();
    a.node.remove();
    const c = add("c", 15);
    rerender({});
    expect(unobserve).toHaveBeenCalledWith(a.node);
    expect(c.read).toHaveBeenCalledTimes(1);
    expect(result.current.totalHeight).toBe(170);
    c.read.mockReturnValue(25);
    rerender({ targetKey: "c" });
    expect(result.current.totalHeight).toBe(180);
    expect(style).toHaveBeenCalledTimes(1);
    unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("invalidates widths, fonts and language while ignoring skipped and zero-height placeholders", () => {
    const { a, b, notify, resize, rerender, result, unmount } = measuredRows();
    a.read.mockReturnValue(0);
    notify(a.node);
    expect(result.current.getRowOffset("b")).toBe(45);
    const checkVisibility = vi.fn(() => false);
    Object.assign(a.node, { checkVisibility });
    a.read.mockReturnValue(999);
    notify(a.node);
    expect(checkVisibility).toHaveBeenCalledWith({ contentVisibilityAuto: true });
    expect(result.current.getRowOffset("b")).toBe(45);
    checkVisibility.mockReturnValue(true);
    a.read.mockReturnValue(50);
    act(() => { a.node.dispatchEvent(Object.assign(new Event("contentvisibilityautostatechange"), { skipped: false })); });
    expect(result.current.getRowOffset("b")).toBe(55);
    b.node.remove();
    a.read.mockReturnValue(80);
    resize();
    expect(result.current.getRowOffset("c")).toBe(85 + 96);
    a.read.mockReturnValue(100);
    rerender({ size: 16 });
    expect(result.current.getRowOffset("b")).toBe(105);
    a.read.mockReturnValue(120);
    rerender({ size: 16, language: "zh-CN" });
    expect(result.current.getRowOffset("b")).toBe(125);
    unmount();
  });

  it("never takes a new row's content-visibility placeholder for its height", () => {
    const { add, result, rerender, notify, style, unmount } = measuredRows();
    const read = window.getComputedStyle.bind(window);
    vi.mocked(style).mockRestore();
    vi.spyOn(window, "getComputedStyle").mockImplementation((node, pseudo) => {
      const value = read(node, pseudo);
      if ((node as HTMLElement).dataset.row !== "c") return value;
      return new Proxy(value, {
        get: (target, name) => name === "getPropertyValue"
          ? (property: string) => property === "content-visibility" ? "auto" : target.getPropertyValue(property)
          : Reflect.get(target, name),
      });
    });
    const before = result.current.totalHeight;
    // Chromium reports the 72px placeholder, and checkVisibility() still says true, until its first decision.
    const c = add("c", 72);
    Object.assign(c.node, { checkVisibility: () => true });
    rerender({});
    notify(c.node, 72);
    expect(result.current.totalHeight).toBe(before);
    c.read.mockReturnValue(1143);
    act(() => { c.node.dispatchEvent(Object.assign(new Event("contentvisibilityautostatechange"), { skipped: false })); });
    expect(result.current.totalHeight).toBe(120 + 1143 + 5);
    unmount();
  });

  it("counts only inter-row gaps, retaining margins across measurement and reset", () => {
    const scroller = document.createElement("div");
    Object.defineProperties(scroller, { clientHeight: { value: 400 }, clientWidth: { value: 600 } });
    const column = document.createElement("div");
    column.style.rowGap = "10px";
    for (const [id, height] of [["a", 40], ["b", 70]] as const) {
      const node = document.createElement("div");
      node.dataset.row = id;
      node.style.margin = "2px 0 3px";
      Object.defineProperty(node, "offsetHeight", { value: height });
      column.append(node);
    }
    const { result, rerender, unmount } = renderHook(({ keys, resetKey }) => useVirtualRows(
      keys, { current: scroller }, { current: column }, { visible: true, pinTail: true, tailReservePx: 800, resetKey },
    ), { initialProps: { keys: ["a", "b"], resetKey: "first" } });
    expect(result.current.getRowOffset("b")).toBe(55);
    expect(result.current.totalHeight).toBe(130);
    column.replaceChildren();
    rerender({ keys: ["a", "b", "c"], resetKey: "first" });
    expect(result.current.totalHeight).toBe(130 + 96);
    rerender({ keys: ["a"], resetKey: "first" });
    expect(result.current.totalHeight).toBe(45);
    rerender({ keys: ["a"], resetKey: "second" });
    expect(result.current.totalHeight).toBe(96 - 10);
    rerender({ keys: [], resetKey: "second" });
    expect(result.current.totalHeight).toBe(0);
    unmount();
  });

  it("includes margins and gap, ignores zero geometry, and invalidates offscreen heights on layout changes", () => {
    const keys = Array.from({ length: 100 }, (_, index) => String(index));
    const scroller = document.createElement("div");
    const column = document.createElement("div");
    column.style.rowGap = "10px";
    const node = document.createElement("div");
    node.dataset.row = "0";
    node.style.margin = "2px 0 3px";
    column.append(node);
    let width = 600;
    let height = 480;
    let measured = 110;
    Object.defineProperties(scroller, { clientWidth: { get: () => width }, clientHeight: { get: () => height } });
    Object.defineProperty(node, "offsetHeight", { get: () => measured });
    const { result, rerender, unmount } = renderHook((layoutSignature: string) => useVirtualRows(
      keys, { current: scroller }, { current: column }, { visible: true, pinTail: true, layoutSignature },
    ), { initialProps: "small" });
    const spacer = () => result.current.window.topSpacerPx;
    const initial = spacer();
    expect(result.current.getRowOffset("1")).toBe(125);
    expect(result.current.findIndexAtOffset(124.9)).toBe(0);
    expect(result.current.findIndexAtOffset(125)).toBe(1);
    width = 0;
    measured = 400;
    rerender("small");
    expect(spacer()).toBe(initial);
    width = 600;
    height = 0;
    rerender("small");
    expect(spacer()).toBe(initial);
    height = 480;
    node.remove();
    rerender("large");
    expect(result.current.getRowOffset("1")).toBe(96);
    expect(result.current.findIndexAtOffset(124)).toBe(1);
    expect(initial - spacer()).toBe(125 - 96);
    unmount();
  });
});

describe("logical row coordinates", () => {
  it("stops adding reserve once the latest turn fills it, without changing row offsets", () => {
    const keys = Array.from({ length: 100 }, (_, i) => String(i));
    const ref = { current: null };
    const { result, rerender, unmount } = renderHook(
      (latestTurnStartIndex: number) =>
        useVirtualRows(keys, ref, ref, { visible: true, pinTail: true, tailReservePx: 384, latestTurnStartIndex }),
      { initialProps: 98 },
    );
    act(() => result.current.onScrollMetrics(0, 480));
    const { getRowOffset, totalHeight } = result.current;
    expect(result.current.window.startIndex).toBe(97 - VIRTUAL_OVERSCAN);
    rerender(96);
    expect(result.current.window.startIndex).toBe(95 - VIRTUAL_OVERSCAN);
    rerender(80);
    expect(result.current.window.startIndex).toBe(95 - VIRTUAL_OVERSCAN);
    expect(result.current.totalHeight).toBe(totalHeight);
    expect(result.current.getRowOffset).toBe(getRowOffset);
    unmount();
  });

  it("updates the reserved window and anchor without changing logical offsets", () => {
    const keys = Array.from({ length: 200 }, (_, i) => String(i));
    const ref = { current: null };
    const initialProps: { tailReservePx: number; anchorKey?: string } = { tailReservePx: 0 };
    const { result, rerender, unmount } = renderHook(
      (options) => useVirtualRows(keys, ref, ref, { visible: true, pinTail: false, ...options }),
      { initialProps },
    );
    const { getRowOffset, totalHeight } = result.current;
    expect(totalHeight).toBe(200 * 96);
    act(() => result.current.onScrollMetrics(totalHeight + 100, 1200));
    expect(result.current.window.startIndex).toBe(179);
    rerender({ tailReservePx: 1600 });
    expect(result.current.window.startIndex).toBe(191);
    rerender({ tailReservePx: 1600, anchorKey: "188" });
    expect(result.current.window.startIndex).toBe(188);
    expect(result.current.window.endIndex).toBe(200);
    expect(result.current.totalHeight).toBe(totalHeight);
    expect(result.current.getRowOffset).toBe(getRowOffset);
    expect(result.current.findIndexAtOffset(totalHeight + 100)).toBe(199);
    act(() => result.current.onScrollMetrics(0, 1200));
    expect(result.current.window.endIndex).toBe(21);
    unmount();
  });

  it("uses exact boundaries independent of overscan and scroll position", () => {
    const keys = Array.from({ length: 200 }, (_, i) => String(i));
    const ref = { current: null };
    const { result, unmount } = renderHook(() => useVirtualRows(keys, ref, ref, { visible: true, pinTail: false }));
    const lookup = result.current.findIndexAtOffset;
    act(() => result.current.onScrollMetrics(9600, 480));
    expect(result.current.findIndexAtOffset).toBe(lookup);
    expect(result.current.rowIndexByKey.get("100")).toBe(100);
    expect(result.current.getRowOffset("100")).toBe(9600);
    expect(result.current.getRowOffset("missing")).toBeUndefined();
    expect(lookup(-10)).toBe(0);
    expect(lookup(9599)).toBe(99);
    expect(lookup(9600)).toBe(100);
    expect(lookup(1e6)).toBe(199);
    expect(result.current.window.startIndex).toBeLessThan(100);
    unmount();
  });

  it("measures short lists and drops stale anchors on paging", () => {
    const scroller = document.createElement("div");
    Object.defineProperties(scroller, { clientHeight: { value: 500 }, clientWidth: { value: 500 } });
    const column = document.createElement("div");
    const row = document.createElement("div");
    row.dataset.row = "a";
    Object.defineProperty(row, "offsetHeight", { value: 38 });
    column.append(row);
    const { result, rerender, unmount } = renderHook((keys: string[]) => useVirtualRows(
      keys, { current: scroller }, { current: column }, { visible: true, pinTail: false },
    ), { initialProps: ["a", "b"] });
    expect(result.current.getRowOffset("b")).toBe(38);
    expect(result.current.findIndexAtOffset(38)).toBe(1);
    row.remove();
    rerender(["b"]);
    expect(result.current.rowIndexByKey.has("a")).toBe(false);
    expect(result.current.getRowOffset("b")).toBe(0);
    rerender([]);
    expect(result.current.findIndexAtOffset(0)).toBe(-1);
    unmount();
  });
});
