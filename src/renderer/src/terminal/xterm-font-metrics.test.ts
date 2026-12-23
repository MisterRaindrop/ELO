// @vitest-environment jsdom

import headless from "@xterm/headless";
import type { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalResizeController } from "./TerminalResizeController";
import { attachXtermFontMetrics, notifyXtermFontMetricsChanged } from "./xterm-font-metrics";
import { gpuRendererState, resetGpuRendererForTests, showGpuRenderer } from "./terminal-gpu";

const webgl = vi.hoisted(() => ({ activated: vi.fn(), disposed: vi.fn() }));
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    activate(terminal: Terminal): void { webgl.activated(terminal); }
    dispose(): void { webgl.disposed(); }
    onContextLoss(): { dispose(): void } { return { dispose() {} }; }
  },
}));

function fontSet(initialStatus: "loading" | "loaded" = "loading") {
  let ready!: () => void;
  let status = initialStatus;
  const faces: Array<{ family: string; style: string; weight: string; stretch: string; variant: string; unicodeRange: string; status: string }> = initialStatus === "loaded"
    ? [{ family: "Test Mono", style: "normal", weight: "400", stretch: "normal", variant: "normal", unicodeRange: "U+0-10FFFF", status: "loaded" }]
    : [];
  const fonts = Object.assign(new EventTarget(), { ready: new Promise<void>((resolve) => {
    ready = () => { status = "loaded"; if (faces.length === 0) faces.push({ family: "Test Mono", style: "normal", weight: "400", stretch: "normal", variant: "normal", unicodeRange: "U+0-10FFFF", status: "loaded" }); resolve(); };
  }) });
  Object.defineProperty(fonts, "status", { configurable: true, get: () => status });
  Object.defineProperty(fonts, Symbol.iterator, { configurable: true, value: function* () { yield* faces; } });
  Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
  return { fonts, ready, addLoadedFace: () => faces.push({ family: "Test CJK", style: "normal", weight: "400", stretch: "normal", variant: "normal", unicodeRange: "U+4E00-9FFF", status: "loaded" }) };
}

function target() {
  // Use xterm's real addon manager so terminal.dispose() exercises automatic unsubscribe.
  const terminal = new headless.Terminal({ cols: 80, rows: 24 }) as unknown as Terminal;
  Object.defineProperty(terminal, "element", { value: document.createElement("div") });
  const cache = { clear: vi.fn() };
  const charSize = { measure: vi.fn() };
  const render = { _renderer: { value: { _widthCache: cache } }, handleCharSizeChanged: vi.fn() };
  const core = (terminal as unknown as { _core: Record<string, unknown> })._core;
  Object.assign(core, { _charSizeService: charSize, _renderService: render });
  terminal.clearTextureAtlas = vi.fn();
  terminal.refresh = vi.fn();
  const fit = vi.fn();
  return { terminal, core, cache, charSize, render, fit };
}

const disposals: (() => void)[] = [];
const originalFonts = Object.getOwnPropertyDescriptor(document, "fonts");
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  resetGpuRendererForTests();
  webgl.activated.mockClear();
  webgl.disposed.mockClear();
  for (const dispose of disposals.splice(0)) dispose();
  if (originalFonts) Object.defineProperty(document, "fonts", originalFonts);
  else Reflect.deleteProperty(document, "fonts");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fixture() {
  const test = target();
  disposals.push(() => test.terminal.dispose());
  return test;
}

describe("xterm font metrics", () => {
  it("invalidates a real DOM WidthCache when only the CJK fallback changes", async () => {
    const { ready } = fontSet();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.stubGlobal("matchMedia", () => ({
      matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
    }));
    let punctuationWidth = 20;
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      if (!this.classList.contains("xterm-char-measure-element")) return 0;
      return (this.textContent?.length ?? 0) * (this.textContent?.startsWith("，") ? punctuationWidth : 10);
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(20);
    const { Terminal: BrowserTerminal } = await import("@xterm/xterm");
    const terminal = new BrowserTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    container.className = "terminal-view";
    document.body.append(container);
    disposals.push(() => { terminal.dispose(); container.remove(); });
    terminal.open(container);
    const core = (terminal as unknown as { _core: {
      _charSizeService: { width: number };
      _renderService: { _renderer: { value: { _widthCache: { get(text: string, bold: boolean, italic: boolean): number } } } };
    } })._core;
    const cache = core._renderService._renderer.value._widthCache;
    expect(cache.get("，", false, false)).toBe(20);
    const asciiWidth = core._charSizeService.width;
    punctuationWidth = 24;
    expect(cache.get("，", false, false)).toBe(20);
    attachXtermFontMetrics(terminal, vi.fn());
    ready();
    await vi.runAllTimersAsync();
    expect(core._charSizeService.width).toBe(asciiWidth);
    expect(cache.get("，", false, false)).toBe(24);

    // The inherited CSS isolation selector covers real rows AND both measurement nodes.
    expect(terminal.element!.matches(".terminal-view .xterm")).toBe(true);
    for (const selector of [".xterm-rows", ".xterm-char-measure-element", ".xterm-width-cache-measure-container"]) {
      const nodes = container.querySelectorAll(selector);
      expect(nodes.length).toBeGreaterThan(0);
      for (const node of nodes) expect(node.closest(".xterm")).toBe(terminal.element);
    }
  });

  it("remeasures, clears caches and refits/refreshes on ready and subsequent loadingdone", async () => {
    const { fonts, ready, addLoadedFace } = fontSet();
    const test = fixture();
    attachXtermFontMetrics(test.terminal, test.fit);
    expect(test.charSize.measure).not.toHaveBeenCalled();
    ready();
    await vi.runAllTimersAsync();
    expect(test.cache.clear).toHaveBeenCalledOnce();
    expect(test.charSize.measure).toHaveBeenCalledOnce();
    // Must happen even when measure() does not emit a char size change (CJK-only fallback).
    expect(test.render.handleCharSizeChanged).toHaveBeenCalledOnce();
    expect(test.terminal.clearTextureAtlas).not.toHaveBeenCalled();
    expect(test.fit).toHaveBeenCalledOnce();
    expect(test.terminal.refresh).toHaveBeenCalledExactlyOnceWith(0, 23);
    addLoadedFace();
    fonts.dispatchEvent(new Event("loadingdone"));
    fonts.dispatchEvent(new Event("loadingdone"));
    await vi.runAllTimersAsync();
    expect(test.cache.clear).toHaveBeenCalledTimes(2);
    expect(test.charSize.measure).toHaveBeenCalledTimes(2);
    expect(test.fit).toHaveBeenCalledTimes(2);
    expect(test.terminal.refresh).toHaveBeenCalledTimes(2);
  });

  it("coalesces ready and loadingdone without notifying the PTY for an unchanged grid", async () => {
    const { fonts, ready, addLoadedFace } = fontSet();
    const test = fixture();
    const onResize = vi.fn();
    const resize = new TerminalResizeController({
      container: { clientWidth: 800, clientHeight: 480 }, terminal: test.terminal, fit: test.fit,
      connectionId: () => "connection", onResize, onReady: vi.fn(),
    });
    disposals.push(() => resize.dispose());
    resize.sync();
    test.fit.mockClear(); onResize.mockClear();
    attachXtermFontMetrics(test.terminal, () => resize.sync());
    ready();
    fonts.dispatchEvent(new Event("loadingdone"));
    await vi.runAllTimersAsync();
    expect(test.fit).toHaveBeenCalledOnce();
    expect(onResize).not.toHaveBeenCalled();

    test.fit.mockImplementationOnce(() => test.terminal.resize(90, 25));
    addLoadedFace();
    fonts.dispatchEvent(new Event("loadingdone"));
    await vi.runAllTimersAsync();
    expect(onResize).toHaveBeenCalledExactlyOnceWith("connection", 90, 25);
    expect(test.terminal.refresh).toHaveBeenLastCalledWith(0, 24);
  });

  it("rebuilds both WebGL renderers once per font batch without clearing the shared atlas", async () => {
    const { fonts, ready, addLoadedFace } = fontSet();
    const first = fixture(), second = fixture();
    for (const { terminal } of [first, second]) showGpuRenderer(terminal);
    expect(webgl.activated.mock.calls).toEqual([[first.terminal], [second.terminal]]);
    attachXtermFontMetrics(first.terminal, first.fit);
    attachXtermFontMetrics(second.terminal, second.fit);
    ready();
    await vi.runAllTimersAsync();
    expect(webgl.disposed).toHaveBeenCalledTimes(2);
    expect(webgl.activated.mock.calls.slice(2)).toEqual([[first.terminal], [second.terminal]]);
    expect(webgl.disposed.mock.invocationCallOrder[1]).toBeLessThan(webgl.activated.mock.invocationCallOrder[2]);

    addLoadedFace();
    fonts.dispatchEvent(new Event("loadingdone"));
    fonts.dispatchEvent(new Event("loadingdone"));
    await vi.runAllTimersAsync();
    expect(webgl.disposed).toHaveBeenCalledTimes(4);
    expect(webgl.activated.mock.calls.slice(4)).toEqual([[first.terminal], [second.terminal]]);
    for (const { terminal, fit } of [first, second]) {
      expect(terminal.clearTextureAtlas).not.toHaveBeenCalled();
      expect(fit).toHaveBeenCalledTimes(2);
      expect(terminal.refresh).toHaveBeenLastCalledWith(0, 23);
      expect(gpuRendererState(terminal)).toBe("shown");
    }
  });

  it.each(["unsubscribe", "terminal.dispose"])("cancels queued work and ignores late ready/events after %s", async (method) => {
    const { fonts, ready } = fontSet();
    const remove = vi.spyOn(fonts, "removeEventListener");
    const test = fixture();
    const detach = attachXtermFontMetrics(test.terminal, test.fit);
    fonts.dispatchEvent(new Event("loadingdone"));
    if (method === "unsubscribe") detach();
    else test.terminal.dispose();
    detach(); // idempotent, including after the terminal took its addons with it
    ready();
    fonts.dispatchEvent(new Event("loadingdone"));
    await vi.runAllTimersAsync();
    expect(remove).toHaveBeenCalledExactlyOnceWith("loadingdone", expect.any(Function));
    expect(test.cache.clear).not.toHaveBeenCalled();
    expect(test.charSize.measure).not.toHaveBeenCalled();
    expect(test.fit).not.toHaveBeenCalled();
    expect(test.terminal.refresh).not.toHaveBeenCalled();
  });

  it("keeps observing other terminals after one unsubscribes and supports a later subscription", async () => {
    const { fonts, ready } = fontSet();
    const remove = vi.spyOn(fonts, "removeEventListener");
    const first = fixture(), second = fixture();
    const detachFirst = attachXtermFontMetrics(first.terminal, first.fit);
    const detachSecond = attachXtermFontMetrics(second.terminal, second.fit);
    detachFirst();
    ready();
    await vi.runAllTimersAsync();
    expect(first.fit).not.toHaveBeenCalled();
    expect(second.fit).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
    detachSecond();
    const third = fixture();
    attachXtermFontMetrics(third.terminal, third.fit);
    await vi.runAllTimersAsync();
    expect(third.fit).not.toHaveBeenCalled();
  });

  it("does not reinitialize WebGL when fonts were already loaded at attach time", async () => {
    const { fonts, ready } = fontSet("loaded");
    const test = fixture();
    showGpuRenderer(test.terminal);
    attachXtermFontMetrics(test.terminal, test.fit);
    ready();
    fonts.dispatchEvent(new Event("loadingdone"));
    await vi.runAllTimersAsync();
    expect(test.cache.clear).not.toHaveBeenCalled();
    expect(test.charSize.measure).not.toHaveBeenCalled();
    expect(test.fit).not.toHaveBeenCalled();
    expect(webgl.disposed).not.toHaveBeenCalled();
  });

  it("refreshes when the active terminal font size changes even without a font event", async () => {
    const { fonts } = fontSet("loaded");
    const test = fixture();
    showGpuRenderer(test.terminal);
    attachXtermFontMetrics(test.terminal, test.fit);
    test.terminal.options.fontSize = 18;
    notifyXtermFontMetricsChanged(test.terminal);
    await vi.runAllTimersAsync();
    expect(test.fit).toHaveBeenCalledOnce();
    expect(webgl.disposed).toHaveBeenCalledOnce();
    expect(fonts).toBe(document.fonts);
  });

  it("skips a terminal disposed during another terminal's fit", async () => {
    const { ready } = fontSet();
    const first = fixture(), second = fixture();
    attachXtermFontMetrics(first.terminal, first.fit);
    attachXtermFontMetrics(second.terminal, second.fit);
    first.fit.mockImplementation(() => second.terminal.dispose());
    ready();
    await vi.runAllTimersAsync();
    expect(second.fit).not.toHaveBeenCalled();
    expect(second.terminal.refresh).not.toHaveBeenCalled();
  });

  it.each([undefined, { _charSizeService: { measure: 1 }, _renderService: { handleCharSizeChanged: false } }])(
    "still fits and refreshes when xterm private internals change: %s", async (core) => {
      const { ready } = fontSet();
      const test = fixture();
      const terminal = { element: test.terminal.element, rows: 24, _core: core,
        loadAddon: vi.fn(), clearTextureAtlas: vi.fn(), refresh: vi.fn() } as unknown as Terminal;
      disposals.push(attachXtermFontMetrics(terminal, test.fit));
      ready();
      await vi.runAllTimersAsync();
      expect(test.fit).toHaveBeenCalledOnce();
      expect(terminal.refresh).toHaveBeenCalledExactlyOnceWith(0, 23);
    },
  );

  it("isolates throwing private methods from fit/refresh", async () => {
    const { ready } = fontSet();
    const test = fixture();
    for (const method of [test.cache.clear, test.charSize.measure, test.render.handleCharSizeChanged]) {
      vi.mocked(method).mockImplementation(() => { throw new Error("renderer changed"); });
    }
    attachXtermFontMetrics(test.terminal, test.fit);
    ready();
    await vi.runAllTimersAsync();
    expect(test.fit).toHaveBeenCalledOnce();
    expect(test.terminal.refresh).toHaveBeenCalledExactlyOnceWith(0, 23);
  });

  it("does nothing when document.fonts is absent", async () => {
    Object.defineProperty(document, "fonts", { configurable: true, value: undefined });
    const test = fixture();
    attachXtermFontMetrics(test.terminal, test.fit)();
    await vi.runAllTimersAsync();
    expect(test.charSize.measure).not.toHaveBeenCalled();
    expect(test.terminal.clearTextureAtlas).not.toHaveBeenCalled();
    expect(test.fit).not.toHaveBeenCalled();
    expect(test.terminal.refresh).not.toHaveBeenCalled();
  });
});
