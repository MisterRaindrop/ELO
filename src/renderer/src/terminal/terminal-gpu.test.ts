import { afterEach, describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";

const webgl = vi.hoisted(() => ({
  addons: [] as { disposed: number; loseContext(): void; mergeAtlasPage(): void }[],
  refuse: false,
}));

vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    disposed = 0;
    private lost: (() => void) | undefined;
    private removedAtlas: (() => void) | undefined;
    constructor() {
      webgl.addons.push(this);
    }
    onContextLoss(listener: () => void): { dispose(): void } {
      this.lost = listener;
      return { dispose: () => { this.lost = undefined; } };
    }
    onRemoveTextureAtlasCanvas(listener: () => void): { dispose(): void } {
      this.removedAtlas = listener;
      return { dispose: () => { this.removedAtlas = undefined; } };
    }
    loseContext(): void {
      this.lost?.();
    }
    mergeAtlasPage(): void {
      this.removedAtlas?.();
    }
    dispose(): void {
      this.disposed += 1;
    }
  },
}));

import {
  atlasRebuildWindowMs, dropAllGpuRenderers, dropGpuRenderer, getGpuRendererMetrics, gpuRendererState, hideGpuRenderer,
  markGpuRendererShown, maxAtlasRebuildsInWindow, maxHiddenWebglDevicePixels, maxRetainedHiddenWebgl, maxTotalWebglContexts,
  refreshGpuFontMetrics, repaint, resetGpuRendererForTests, setGpuBudgetMode, showGpuRenderer,
} from "./terminal-gpu";

const terminal = () => ({
  rows: 24,
  loadAddon: vi.fn(() => {
    if (webgl.refuse) throw new Error("WebGL2 not supported");
  }),
  clearTextureAtlas: vi.fn(),
  refresh: vi.fn(),
}) as unknown as Terminal & {
  loadAddon: ReturnType<typeof vi.fn>; clearTextureAtlas: ReturnType<typeof vi.fn>; refresh: ReturnType<typeof vi.fn>;
};

afterEach(() => {
  vi.unstubAllGlobals();
  webgl.addons = [];
  webgl.refuse = false;
  resetGpuRendererForTests();
});

describe("terminal WebGL renderers", () => {
  it("preserves the performance budget when the GPU preference is toggled", () => {
    setGpuBudgetMode("performance");
    dropAllGpuRenderers();
    const first = terminal();
    const second = terminal();
    showGpuRenderer(first);
    hideGpuRenderer(first);
    showGpuRenderer(second);
    hideGpuRenderer(second);
    expect(gpuRendererState(first)).toBe("none");
    expect(gpuRendererState(second)).toBe("hidden");
  });

  it("keeps a hidden terminal's renderer and refreshes it without wiping the shared glyph atlas", () => {
    const term = terminal();
    showGpuRenderer(term);
    hideGpuRenderer(term);
    expect(gpuRendererState(term)).toBe("hidden");
    showGpuRenderer(term);
    expect(webgl.addons).toHaveLength(1);
    expect(webgl.addons[0].disposed).toBe(0);
    expect(term.clearTextureAtlas).not.toHaveBeenCalled();
    expect(term.refresh).toHaveBeenCalledWith(0, 23);
    expect(gpuRendererState(term)).toBe("shown");
  });

  it("resyncs cell metrics after a successful attach and an explicit DOM fallback", () => {
    const term = terminal();
    const refit = vi.fn();
    showGpuRenderer(term, refit);
    expect(refit).toHaveBeenCalledTimes(1);
    dropGpuRenderer(term);
    expect(refit).toHaveBeenCalledTimes(2);
  });

  it("repaint refreshes visible rows without calling clearTextureAtlas on the shared atlas", () => {
    const term = terminal();
    repaint(term);
    expect(term.clearTextureAtlas).not.toHaveBeenCalled();
    expect(term.refresh).toHaveBeenCalledWith(0, 23);
  });

  it("rebuilds active WebGL renderers and drops hidden ones once an atlas page merge removes pages", async () => {
    const shown = terminal();
    const split = terminal();
    const background = terminal();
    showGpuRenderer(shown);
    showGpuRenderer(split);
    showGpuRenderer(background);
    hideGpuRenderer(background);
    expect(webgl.addons).toHaveLength(3);

    // One `_mergePages()` call fires `onRemoveTextureAtlasCanvas` four times; coalesce into one rebuild.
    webgl.addons[0].mergeAtlasPage();
    webgl.addons[0].mergeAtlasPage();
    webgl.addons[1].mergeAtlasPage();
    webgl.addons[2].mergeAtlasPage();
    expect(webgl.addons).toHaveLength(3);

    await Promise.resolve();

    // All three previous addons were disposed (releasing the merged shared TextureAtlas),
    // and fresh addons were attached only to the two currently shown terminals.
    expect(webgl.addons.slice(0, 3).every((addon) => addon.disposed === 1)).toBe(true);
    expect(webgl.addons).toHaveLength(5);
    expect(gpuRendererState(shown)).toBe("shown");
    expect(gpuRendererState(split)).toBe("shown");
    expect(gpuRendererState(background)).toBe("none");
    expect(shown.refresh).toHaveBeenCalledWith(0, 23);
    expect(split.refresh).toHaveBeenCalledWith(0, 23);
    expect(getGpuRendererMetrics()).toEqual({
      shownCount: 2, hiddenCount: 0, hiddenDevicePixels: 0, webglAttachCount: 5, atlasRebuildCount: 1,
    });
  });

  it("refreshes a shared atlas after font changes without consuming the page-merge budget", async () => {
    const first = terminal();
    const second = terminal();
    const background = terminal();
    const refitStates: string[] = [];
    showGpuRenderer(first, () => refitStates.push(gpuRendererState(first)));
    showGpuRenderer(second);
    showGpuRenderer(background);
    hideGpuRenderer(background);
    for (let attempt = 0; attempt <= maxAtlasRebuildsInWindow; attempt += 1) {
      const previous = webgl.addons.slice(attempt === 0 ? 0 : -2);
      const count = webgl.addons.length;
      refreshGpuFontMetrics();
      expect(previous.map((addon) => addon.disposed)).toEqual(previous.map(() => 1));
      expect(webgl.addons).toHaveLength(count + 2);
      expect(gpuRendererState(first)).toBe("shown");
      expect(gpuRendererState(second)).toBe("shown");
    }
    expect(gpuRendererState(background)).toBe("none");
    expect(first.clearTextureAtlas).not.toHaveBeenCalled();
    expect(second.clearTextureAtlas).not.toHaveBeenCalled();

    const count = webgl.addons.length;
    webgl.addons.at(-1)!.mergeAtlasPage();
    refreshGpuFontMetrics();
    expect(webgl.addons).toHaveLength(count);
    await Promise.resolve();
    expect(webgl.addons).toHaveLength(count + 2);
    expect(gpuRendererState(first)).toBe("shown");
    expect(gpuRendererState(second)).toBe("shown");
    expect(refitStates).toEqual(Array(maxAtlasRebuildsInWindow + 3).fill("shown"));
    webgl.refuse = true;
    refreshGpuFontMetrics();
    expect(gpuRendererState(first)).toBe("none");
    expect(refitStates.at(-1)).toBe("none");
  });

  it("falls back to DOM instead of looping if atlas page merges repeat within the cooldown window", async () => {
    vi.useFakeTimers();
    try {
      const term = terminal();
      const refit = vi.fn();
      showGpuRenderer(term, refit);
      for (let attempt = 0; attempt < maxAtlasRebuildsInWindow; attempt += 1) {
        webgl.addons.at(-1)!.mergeAtlasPage();
        await Promise.resolve();
        expect(gpuRendererState(term)).toBe("shown");
      }
      // Next merge inside the same window trips the guard and falls back cleanly to DOM.
      webgl.addons.at(-1)!.mergeAtlasPage();
      await Promise.resolve();
      expect(gpuRendererState(term)).toBe("none");
      expect(refit).toHaveBeenCalledTimes(2 + maxAtlasRebuildsInWindow);
      // Subsequent auto starts stay on DOM until GPU is reset.
      const next = terminal();
      showGpuRenderer(next);
      expect(gpuRendererState(next)).toBe("none");

      // After toggling GPU off/on, normal rebuilds work again after the window elapses.
      dropAllGpuRenderers();
      vi.advanceTimersByTime(atlasRebuildWindowMs + 1);
      showGpuRenderer(next);
      expect(gpuRendererState(next)).toBe("shown");
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a scheduled atlas rebuild when GPU renderers are dropped before it runs", async () => {
    const term = terminal();
    showGpuRenderer(term);
    webgl.addons[0].mergeAtlasPage();
    dropAllGpuRenderers();
    await Promise.resolve();
    expect(webgl.addons).toHaveLength(1);
    expect(gpuRendererState(term)).toBe("none");
  });

  it(`keeps at most ${maxRetainedHiddenWebgl} hidden renderers, letting go of the one hidden longest ago`, () => {
    const terms = Array.from({ length: maxRetainedHiddenWebgl + 2 }, terminal);
    for (const term of terms) { showGpuRenderer(term); hideGpuRenderer(term); }
    expect(webgl.addons.map((addon) => addon.disposed)).toEqual([1, 1, ...Array(maxRetainedHiddenWebgl).fill(0)]);
    expect(gpuRendererState(terms[0])).toBe("none");
    // Shown again, a terminal is the most recent: the next one past the limit is the next oldest.
    showGpuRenderer(terms[2]);
    hideGpuRenderer(terms[2]);
    showGpuRenderer(terms[0]);
    hideGpuRenderer(terms[0]);
    expect(gpuRendererState(terms[2])).toBe("hidden");
    expect(gpuRendererState(terms[3])).toBe("none");
  });

  it("enforces the physical pixel budget in oldest-first order and accounts only for hidden panes", () => {
    expect(maxHiddenWebglDevicePixels).toBe(8_000_000);
    const [visible, old, middle, recent] = Array.from({ length: 4 }, terminal);
    for (const term of [visible, old, middle, recent]) showGpuRenderer(term);
    hideGpuRenderer(old, 3_000_000);
    hideGpuRenderer(middle, 5_000_000);
    expect(getGpuRendererMetrics().hiddenDevicePixels).toBe(8_000_000);
    hideGpuRenderer(recent, 3_000_000);
    expect(gpuRendererState(old)).toBe("none");
    expect(gpuRendererState(visible)).toBe("shown");
    expect(getGpuRendererMetrics()).toMatchObject({ shownCount: 1, hiddenCount: 2, hiddenDevicePixels: 8_000_000 });
    showGpuRenderer(middle);
    expect(getGpuRendererMetrics()).toMatchObject({ shownCount: 2, hiddenCount: 1, hiddenDevicePixels: 3_000_000, webglAttachCount: 4 });
    dropGpuRenderer(recent);
    expect(getGpuRendererMetrics().hiddenDevicePixels).toBe(0);
  });

  it("keeps both large contexts warm when layout claims the incoming pane before passive hide", () => {
    const panes = [terminal(), terminal()];
    for (const pane of panes) showGpuRenderer(pane);
    const pixels = 6_000_000;
    hideGpuRenderer(panes[1], pixels);
    for (let i = 0; i < 30; i++) {
      const incoming = panes[(i + 1) % 2];
      expect(markGpuRendererShown(incoming)).toBe(true);
      hideGpuRenderer(panes[i % 2], pixels);
      showGpuRenderer(incoming);
      expect(getGpuRendererMetrics()).toEqual({
        shownCount: 1, hiddenCount: 1, hiddenDevicePixels: pixels, webglAttachCount: 2, atlasRebuildCount: 0,
      });
    }
  });

  it("retains the most recently hidden pane even when it alone exceeds the area budget", () => {
    const [first, second] = [terminal(), terminal()];
    showGpuRenderer(first);
    showGpuRenderer(second);
    hideGpuRenderer(first, 2_000_000);
    hideGpuRenderer(second, 9_000_000);
    expect(gpuRendererState(first)).toBe("none");
    expect(getGpuRendererMetrics()).toMatchObject({ hiddenCount: 1, hiddenDevicePixels: 9_000_000 });
    showGpuRenderer(second);
    expect(second.loadAddon).toHaveBeenCalledOnce();
  });

  it("retains the six most recently hidden renderers when the pixel budget is disabled", () => {
    vi.stubGlobal("__MOSHI_DISABLE_GPU_PIXEL_BUDGET__", true);
    const terms = Array.from({ length: maxRetainedHiddenWebgl + 1 }, terminal);
    const pixels = maxHiddenWebglDevicePixels + 1;
    for (const term of terms) {
      showGpuRenderer(term);
      hideGpuRenderer(term, pixels);
    }
    expect(gpuRendererState(terms[0])).toBe("none");
    expect(terms.slice(1).map(gpuRendererState)).toEqual(Array(maxRetainedHiddenWebgl).fill("hidden"));
  });

  it("evicts hidden contexts before a new attach and keeps all 14 visible panes when full", () => {
    expect(maxTotalWebglContexts).toBe(14);
    const terms = Array.from({ length: maxTotalWebglContexts }, terminal);
    for (const term of terms) showGpuRenderer(term);
    const [old, recent] = terms;
    const loseContext = vi.fn();
    Object.assign(old, { element: { querySelector: () => ({ getContext: () => ({ getExtension: () => ({ loseContext }) }) }) } });
    hideGpuRenderer(old, 2_000_000);
    hideGpuRenderer(recent, 2_000_000);
    const replacement = terminal();
    replacement.loadAddon.mockImplementation(() => {
      expect(webgl.addons[0].disposed).toBe(1);
    });
    showGpuRenderer(replacement);
    expect(loseContext).toHaveBeenCalledOnce();
    expect(gpuRendererState(recent)).toBe("hidden");
    expect(getGpuRendererMetrics()).toMatchObject({ shownCount: 13, hiddenCount: 1 });
    showGpuRenderer(recent);
    const overflow = terminal();
    showGpuRenderer(overflow, undefined, true);
    expect(overflow.loadAddon).not.toHaveBeenCalled();
    expect(getGpuRendererMetrics()).toMatchObject({ shownCount: 14, hiddenCount: 0, webglAttachCount: 15 });
    expect(terms.slice(1).every((term) => gpuRendererState(term) === "shown")).toBe(true);
  });

  it("drops a lost context back to DOM, asks for a refit, and builds a new one next time", () => {
    const term = terminal();
    const refit = vi.fn();
    showGpuRenderer(term, refit);
    webgl.addons[0].loseContext();
    expect(webgl.addons[0].disposed).toBe(1);
    expect(refit).toHaveBeenCalledTimes(2);
    expect(gpuRendererState(term)).toBe("none");
    showGpuRenderer(term);
    expect(webgl.addons).toHaveLength(2);
  });

  it("drops at once for a skin or a closing terminal, and hiding afterwards keeps nothing", () => {
    const term = terminal();
    showGpuRenderer(term);
    dropGpuRenderer(term);
    hideGpuRenderer(term);
    expect(webgl.addons[0].disposed).toBe(1);
    expect(gpuRendererState(term)).toBe("none");
  });

  it("stops trying after failures in a row until GPU is turned off and on again", () => {
    webgl.refuse = true;
    for (let i = 0; i < 3; i += 1) showGpuRenderer(terminal());
    expect(webgl.addons.every((addon) => addon.disposed === 1)).toBe(true);
    webgl.refuse = false;
    const later = terminal();
    showGpuRenderer(later);
    expect(later.loadAddon).not.toHaveBeenCalled();
    dropAllGpuRenderers();
    showGpuRenderer(later);
    expect(gpuRendererState(later)).toBe("shown");
  });

  it("a failure on one terminal does not keep the next from WebGL", () => {
    webgl.refuse = true;
    showGpuRenderer(terminal());
    webgl.refuse = false;
    const next = terminal();
    showGpuRenderer(next);
    expect(gpuRendererState(next)).toBe("shown");
  });
});

it("GPU On retries after Auto's circuit breaker and still falls back on an error", () => {
  webgl.refuse = true;
  for (let i = 0; i < 3; i += 1) showGpuRenderer(terminal());
  const forced = terminal();
  showGpuRenderer(forced, undefined, true);
  expect(forced.loadAddon).toHaveBeenCalledOnce();
  expect(gpuRendererState(forced)).toBe("none");
  webgl.refuse = false;
  showGpuRenderer(forced, undefined, true);
  expect(gpuRendererState(forced)).toBe("shown");
});
