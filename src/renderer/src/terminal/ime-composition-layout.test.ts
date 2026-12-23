// @vitest-environment jsdom

import type { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachImeCompositionLayout } from "./ime-composition-layout";
import { attachImeTrace } from "./ime-trace";

type Listener = () => void;

interface MockTerminalHarness {
  terminal: Terminal;
  container: HTMLDivElement;
  screen: HTMLDivElement;
  helpers: HTMLDivElement;
  textarea: HTMLTextAreaElement;
  compositionView: HTMLDivElement;
  state: {
    cols: number;
    rows: number;
    cursorX: number;
    cursorY: number;
    baseY: number;
    viewportY: number;
    cellWidth: number;
    cellHeight: number;
    fontSize: number;
    fontFamily: string;
  };
  emitRender: () => void;
  emitScroll: () => void;
  emitResize: () => void;
}

function createMockTerminalHarness(overrides?: Partial<MockTerminalHarness["state"]>): MockTerminalHarness {
  const state: MockTerminalHarness["state"] = {
    cols: 80,
    rows: 20,
    cursorX: 0,
    cursorY: 0,
    baseY: 0,
    viewportY: 0,
    cellWidth: 10,
    cellHeight: 20,
    fontSize: 14,
    fontFamily: "Menlo, monospace",
    ...overrides,
  };

  const container = document.createElement("div");
  container.className = "terminal-view";
  const xtermRoot = document.createElement("div");
  xtermRoot.className = "xterm";
  const screen = document.createElement("div");
  screen.className = "xterm-screen";
  const helpers = document.createElement("div");
  helpers.className = "xterm-helpers";
  const textarea = document.createElement("textarea");
  textarea.className = "xterm-helper-textarea";
  const compositionView = document.createElement("div");
  compositionView.className = "composition-view";

  helpers.append(textarea, compositionView);
  screen.append(helpers);
  xtermRoot.append(screen);
  container.append(xtermRoot);
  document.body.append(container);

  vi.spyOn(screen, "getBoundingClientRect").mockImplementation(() => {
    const width = state.cols * state.cellWidth;
    const height = state.rows * state.cellHeight;
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: width,
      bottom: height,
      width,
      height,
      toJSON: () => ({}),
    } as DOMRect;
  });

  const renderListeners = new Set<Listener>();
  const scrollListeners = new Set<Listener>();
  const resizeListeners = new Set<Listener>();

  const makeEvent = (set: Set<Listener>) => (fn: Listener) => {
    set.add(fn);
    return { dispose: () => set.delete(fn) };
  };

  const terminal = {
    get cols() {
      return state.cols;
    },
    get rows() {
      return state.rows;
    },
    get textarea() {
      return textarea;
    },
    get options() {
      return {
        fontSize: state.fontSize,
        fontFamily: state.fontFamily,
      };
    },
    buffer: {
      get active() {
        return {
          get cursorX() {
            return state.cursorX;
          },
          get cursorY() {
            return state.cursorY;
          },
          get baseY() {
            return state.baseY;
          },
          get viewportY() {
            return state.viewportY;
          },
        };
      },
    },
    _core: {
      _renderService: {
        dimensions: {
          css: {
            cell: {
              get width() {
                return state.cellWidth;
              },
              get height() {
                return state.cellHeight;
              },
            },
          },
        },
      },
    },
    onRender: makeEvent(renderListeners),
    onScroll: makeEvent(scrollListeners),
    onResize: makeEvent(resizeListeners),
  } as unknown as Terminal;

  return {
    terminal,
    container,
    screen,
    helpers,
    textarea,
    compositionView,
    state,
    emitRender: () => renderListeners.forEach((fn) => fn()),
    emitScroll: () => scrollListeners.forEach((fn) => fn()),
    emitResize: () => resizeListeners.forEach((fn) => fn()),
  };
}

function mockElementRect(element: HTMLElement, rect: Partial<DOMRect>): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(element, "getBoundingClientRect").mockImplementation(() => ({
    x: rect.left ?? 0,
    y: rect.top ?? 0,
    top: rect.top ?? 0,
    left: rect.left ?? 0,
    right: (rect.left ?? 0) + (rect.width ?? 0),
    bottom: (rect.top ?? 0) + (rect.height ?? 0),
    width: rect.width ?? 0,
    height: rect.height ?? 0,
    toJSON: () => ({}),
  } as DOMRect));
}

describe("attachImeCompositionLayout", () => {
  let harness: MockTerminalHarness;

  beforeEach(() => {
    vi.useFakeTimers();
    harness = createMockTerminalHarness();
  });

  afterEach(() => {
    harness.container.remove();
    delete window.__moshiImeTrace;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("renders full-width wrapped overlay with first-line cursor indent and non-occluding inline text span", () => {
    harness.state.cursorX = 70;
    harness.state.cursorY = 3;
    const controller = attachImeCompositionLayout(harness.terminal, harness.container);

    expect(harness.helpers.dataset.mhImeOverlay).toBe("true");
    const overlay = harness.helpers.querySelector<HTMLElement>(".mh-composition-overlay");
    const textSpan = overlay?.querySelector<HTMLElement>(".mh-composition-text");
    expect(overlay).not.toBeNull();
    expect(textSpan).not.toBeNull();

    // Activate composition at col 70 (left = 700px) of 80-col (800px) screen
    harness.compositionView.classList.add("active");
    harness.compositionView.textContent = "然后我想把这一整段话继续说下去看看换行效果";
    mockElementRect(harness.compositionView, { left: 700, top: 60, width: 220, height: 20 });
    mockElementRect(overlay!, { left: 0, top: 60, width: 800, height: 60 });

    controller.sync();

    expect(overlay!.classList.contains("active")).toBe(true);
    expect(overlay!.dataset.clamped).toBe("false");
    expect(overlay!.style.top).toBe("60px");
    expect(overlay!.style.getPropertyValue("--mh-ime-cursor-left")).toBe("700px");
    expect(overlay!.style.lineHeight).toBe("20px");
    expect(overlay!.style.fontSize).toBe("14px");
    expect(overlay!.style.fontFamily).toBe("Menlo, monospace");
    expect(textSpan!.textContent).toBe("然后我想把这一整段话继续说下去看看换行效果");

    // Decoupled single-row textarea anchor: height remains 1 row (20px) even though overlay is 60px tall
    expect(harness.textarea.style.left).toBe("700px");
    expect(harness.textarea.style.top).toBe("60px");
    expect(harness.textarea.style.width).toBe("100px"); // clamped to screenWidth - cursorLeft (800 - 700)
    expect(harness.textarea.style.height).toBe("20px");
    expect(harness.textarea.style.lineHeight).toBe("20px");

    controller.dispose();
  });

  it("shifts overlay upward and resets text-indent when dictating on the bottom row overflows the screen", () => {
    harness.state.rows = 15; // screenHeight = 300px
    harness.state.cursorX = 30; // cursorLeft = 300px
    harness.state.cursorY = 14; // bottom row -> cursorTop = 280px
    const controller = attachImeCompositionLayout(harness.terminal, harness.container);

    const overlay = harness.helpers.querySelector<HTMLElement>(".mh-composition-overlay")!;
    // With 300px indent it wraps to 3 lines (60px); once clamped with indent=0 it fits in 2 lines (40px)
    vi.spyOn(overlay, "getBoundingClientRect").mockImplementation(() => {
      const clamped = overlay.dataset.clamped === "true";
      const height = clamped ? 40 : 60;
      return {
        x: 0,
        y: 0,
        left: 0,
        top: Number.parseFloat(overlay.style.top || "0"),
        right: 800,
        bottom: Number.parseFloat(overlay.style.top || "0") + height,
        width: 800,
        height,
        toJSON: () => ({}),
      } as DOMRect;
    });

    harness.compositionView.classList.add("active");
    harness.compositionView.textContent = "这是一段在终端最底行继续听写的很长的句子";
    controller.sync();

    expect(overlay.classList.contains("active")).toBe(true);
    expect(overlay.dataset.clamped).toBe("true");
    expect(overlay.style.getPropertyValue("--mh-ime-cursor-left")).toBe("0px");
    // Lifted to screenHeight - clampedHeight = 300 - 40 = 260px (never clipped below 300px)
    expect(overlay.style.top).toBe("260px");

    // Textarea anchor stays pinned to the real bottom-row cursor (280px) with 1-row height
    expect(harness.textarea.style.top).toBe("280px");
    expect(harness.textarea.style.left).toBe("300px");
    expect(harness.textarea.style.height).toBe("20px");

    controller.dispose();
  });

  it("caps maxHeight to short pane height and auto-scrolls to newest dictated text", () => {
    harness.state.rows = 4; // screenHeight = 80px (< 8 * 20 = 160px)
    harness.state.cursorX = 5;
    harness.state.cursorY = 3; // cursorTop = 60px
    const controller = attachImeCompositionLayout(harness.terminal, harness.container);

    const overlay = harness.helpers.querySelector<HTMLElement>(".mh-composition-overlay")!;
    mockElementRect(overlay, { left: 0, top: 0, width: 800, height: 80 });
    Object.defineProperty(overlay, "scrollHeight", { configurable: true, value: 240 });
    Object.defineProperty(overlay, "clientHeight", { configurable: true, value: 80 });

    harness.compositionView.classList.add("active");
    harness.compositionView.textContent = "超长听写".repeat(40);
    controller.sync();

    expect(overlay.style.maxHeight).toBe("80px");
    expect(overlay.dataset.clamped).toBe("true");
    expect(overlay.style.top).toBe("0px");
    expect(overlay.scrollTop).toBe(240);

    controller.dispose();
  });

  it("wraps cleanly to the next row when only 1 cell remains on the line and a double-width CJK or emoji glyph is typed", () => {
    harness.state.cols = 80;
    harness.state.rows = 20;
    harness.state.cursorX = 79; // 1 cell (10px) remaining on row 5
    harness.state.cursorY = 5; // top = 100px
    const controller = attachImeCompositionLayout(harness.terminal, harness.container);

    const overlay = harness.helpers.querySelector<HTMLElement>(".mh-composition-overlay")!;
    mockElementRect(overlay, { left: 0, top: 120, width: 800, height: 20 });

    harness.compositionView.classList.add("active");
    harness.compositionView.textContent = "汉字测试";
    controller.sync();

    // Wraps to row 6 (top = 120px) with indent 0 so the 2-cell glyph is never clipped
    expect(overlay.style.top).toBe("120px");
    expect(overlay.style.getPropertyValue("--mh-ime-cursor-left")).toBe("0px");

    // Emoji (2 cells) at last column also wraps cleanly
    harness.compositionView.textContent = "🚀launch";
    controller.sync();
    expect(overlay.style.top).toBe("120px");
    expect(overlay.style.getPropertyValue("--mh-ime-cursor-left")).toBe("0px");

    // Single-width ASCII char fits in the remaining 1 cell on row 5
    harness.compositionView.textContent = "a";
    mockElementRect(overlay, { left: 0, top: 100, width: 800, height: 20 });
    controller.sync();
    expect(overlay.style.top).toBe("100px");
    expect(overlay.style.getPropertyValue("--mh-ime-cursor-left")).toBe("790px");

    controller.dispose();
  });

  it("shifts indent left for a double-width glyph on the very last column of the bottom row", () => {
    harness.state.cols = 80;
    harness.state.rows = 10; // screenHeight = 200px
    harness.state.cursorX = 79; // 1 cell remaining
    harness.state.cursorY = 9; // bottom row (top = 180px)
    const controller = attachImeCompositionLayout(harness.terminal, harness.container);

    const overlay = harness.helpers.querySelector<HTMLElement>(".mh-composition-overlay")!;
    mockElementRect(overlay, { left: 0, top: 180, width: 800, height: 20 });

    harness.compositionView.classList.add("active");
    harness.compositionView.textContent = "汉";
    controller.sync();

    expect(overlay.style.top).toBe("180px");
    expect(overlay.style.getPropertyValue("--mh-ime-cursor-left")).toBe("780px");

    controller.dispose();
  });

  it("accounts for viewport scroll offset (baseY - viewportY) when positioning both overlay and textarea anchor", () => {
    harness.state.rows = 20;
    harness.state.baseY = 12;
    harness.state.viewportY = 9; // scrolled up 3 lines
    harness.state.cursorX = 10;
    harness.state.cursorY = 4; // actual viewport row = (12 - 9) + 4 = 7 -> 140px
    const controller = attachImeCompositionLayout(harness.terminal, harness.container);

    const overlay = harness.helpers.querySelector<HTMLElement>(".mh-composition-overlay")!;
    mockElementRect(overlay, { left: 0, top: 140, width: 800, height: 20 });

    harness.compositionView.classList.add("active");
    harness.compositionView.textContent = "滚动位置";
    controller.sync();

    expect(overlay.style.top).toBe("140px");
    expect(harness.textarea.style.top).toBe("140px");
    expect(harness.textarea.style.left).toBe("100px");

    // When scrolled so far up that cursor is below the viewport, clamp to bottom row with indent 0
    harness.state.viewportY = 0; // viewportCursorRow = 12 + 4 = 16 (still in 20 rows); scroll higher:
    harness.state.baseY = 30;
    harness.state.viewportY = 5; // viewportCursorRow = 29 >= 20
    harness.emitScroll();

    expect(overlay.style.top).toBe("380px"); // 400 - 20
    expect(overlay.style.getPropertyValue("--mh-ime-cursor-left")).toBe("0px");
    expect(harness.textarea.style.top).toBe("380px");

    controller.dispose();
  });

  it("preserves explicit newlines and refreshes on render, resize, composition events, and mutation observer", async () => {
    harness.state.cursorX = 12;
    harness.state.cursorY = 2;
    const controller = attachImeCompositionLayout(harness.terminal, harness.container);

    const overlay = harness.helpers.querySelector<HTMLElement>(".mh-composition-overlay")!;
    const textSpan = overlay.querySelector<HTMLElement>(".mh-composition-text")!;
    mockElementRect(overlay, { left: 0, top: 40, width: 800, height: 40 });

    // Empty compositionstart hides overlay while keeping textarea anchored
    harness.compositionView.classList.add("active");
    harness.compositionView.textContent = "";
    harness.textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    expect(overlay.classList.contains("active")).toBe(false);
    expect(harness.textarea.style.left).toBe("120px");
    expect(harness.textarea.style.top).toBe("40px");

    // compositionupdate with explicit newline activates overlay
    harness.compositionView.textContent = "第一行\n第二行";
    harness.textarea.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: "第一行\n第二行" }));
    expect(overlay.classList.contains("active")).toBe(true);
    expect(textSpan.textContent).toBe("第一行\n第二行");
    expect(overlay.style.getPropertyValue("--mh-ime-cursor-left")).toBe("120px");

    // PTY echo moves cursor during composition -> onRender updates indent and textarea
    harness.state.cursorX = 25;
    harness.emitRender();
    expect(overlay.style.getPropertyValue("--mh-ime-cursor-left")).toBe("250px");
    expect(harness.textarea.style.left).toBe("250px");

    // Terminal resize + font zoom updates overlay metrics
    harness.state.cols = 40;
    harness.state.fontSize = 18;
    harness.emitResize();
    expect(overlay.style.fontSize).toBe("18px");

    // MutationObserver catches xterm updating compositionView without a composition event
    harness.compositionView.textContent = "已更新";
    await Promise.resolve();
    expect(textSpan.textContent).toBe("已更新");

    // compositionend hides overlay
    harness.compositionView.classList.remove("active");
    harness.textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "已更新" }));
    expect(overlay.classList.contains("active")).toBe(false);
    expect(textSpan.textContent).toBe("");

    controller.dispose();
    expect(harness.helpers.querySelector(".mh-composition-overlay")).toBeNull();
    expect(harness.helpers.dataset.mhImeOverlay).toBeUndefined();
  });
});

describe("attachImeTrace geometry enrichment", () => {
  let harness: MockTerminalHarness;

  beforeEach(() => {
    harness = createMockTerminalHarness();
  });

  afterEach(() => {
    harness.container.remove();
    delete window.__moshiImeTrace;
    vi.restoreAllMocks();
  });

  it("remains backwards-compatible with 2 arguments and captures active composition & textarea rects", () => {
    const layout = attachImeCompositionLayout(harness.terminal, harness.container);
    const trace = attachImeTrace(harness.container, harness.textarea);
    const overlay = harness.helpers.querySelector<HTMLElement>(".mh-composition-overlay")!;

    mockElementRect(overlay, { left: 12, top: 80, width: 640, height: 42 });
    mockElementRect(harness.textarea, { left: 120, top: 80, width: 20, height: 20 });

    // When inactive, no compositionRect is attached
    trace.record("idle");
    expect(window.__moshiImeTrace?.at(-1)?.compositionRect).toBeUndefined();

    // When active, compositionRect and textareaRect are captured automatically
    harness.compositionView.classList.add("active");
    harness.compositionView.textContent = "听写测试";
    layout.sync();

    trace.record("sent", JSON.stringify("听写测试"));
    const entry = window.__moshiImeTrace?.at(-1);
    expect(entry?.compositionRect).toEqual({ left: 12, top: 80, width: 640, height: 42 });
    expect(entry?.textareaRect).toEqual({ left: 120, top: 80, width: 20, height: 20 });

    trace.dispose();
    layout.dispose();
  });

  it("includes optional cursor and connection metadata from getMetadata callback and per-record extra", () => {
    const trace = attachImeTrace(harness.container, harness.textarea, () => ({
      connectionId: "conn-1",
      cursorX: 18,
      cursorY: 7,
      baseY: 10,
      viewportY: 8,
    }));

    trace.record("compositionupdate", JSON.stringify("你好"), { paneId: "pane-a" });
    const entry = window.__moshiImeTrace?.at(-1);
    expect(entry).toMatchObject({
      kind: "compositionupdate",
      connectionId: "conn-1",
      paneId: "pane-a",
      cursorX: 18,
      cursorY: 7,
      baseY: 10,
      viewportY: 8,
    });

    trace.dispose();
  });
});
