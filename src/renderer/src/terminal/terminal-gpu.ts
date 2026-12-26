import { registerGpuControls } from "./gpu-preferences";
import { WebglAddon } from "@xterm/addon-webgl";
import type { Terminal } from "@xterm/xterm";

export const maxRetainedHiddenWebgl = 2;
export const maxHiddenWebglDevicePixels = 8_000_000;
/** Leave spare capacity below Chromium's per-page context limit. */
export const maxTotalWebglContexts = 14;
export const performanceHiddenWebgl = 1;
export const performanceHiddenWebglDevicePixels = 4_000_000;
export const performanceTotalWebglContexts = 6;
/** Failed starts in a row (on any terminal) before every terminal stays on the DOM renderer. */
const maxFailuresInARow = 3;
/**
 * `@xterm/addon-webgl@0.18` corrupts its shared TextureAtlas once CJK/color glyph churn fills all
 * atlas pages and triggers `_mergePages()` (page-version collisions in `GlyphRenderer` and a stuck
 * `_requestClearModel` flag). Rebuilding active WebGL addons after a merge disposes the shared
 * atlas from `CharAtlasCache` and starts from a clean single page; if a single screen still forces
 * repeated merges within this window, fall back to the DOM renderer instead of looping.
 */
export const atlasRebuildWindowMs = 10_000;
export const maxAtlasRebuildsInWindow = 3;

interface GpuOwner {
  addon: WebglAddon;
  onRendererChange?: () => void;
  preferGpu: boolean;
  disposables: { dispose(): void }[];
}

/** Exposed at runtime by `@xterm/addon-webgl@0.18` (fires during `TextureAtlas._mergePages`), though omitted from its `.d.ts`. */
type WebglAddonWithAtlasRemoval = WebglAddon & {
  readonly onRemoveTextureAtlasCanvas?: (listener: (canvas: HTMLCanvasElement) => void) => { dispose(): void };
};

/** Terminals that own a WebGL renderer now, shown or hidden. */
const owners = new Map<Terminal, GpuOwner>();
/** Hidden owners, the one hidden longest ago first. */
const hidden = new Map<Terminal, number>();
let hiddenPixels = 0;
let webglAttachCount = 0;
let atlasRebuildCount = 0;
let failuresInARow = 0;
let cancelScheduledAtlasRebuild: (() => void) | undefined;
let atlasRebuildTimes: number[] = [];
let budgetMode: "standard" | "performance" = "standard";

function activeHiddenLimit(): number {
  return budgetMode === "performance" ? performanceHiddenWebgl : maxRetainedHiddenWebgl;
}

function activeHiddenPixelBudget(): number {
  return budgetMode === "performance" ? performanceHiddenWebglDevicePixels : maxHiddenWebglDevicePixels;
}

function activeTotalLimit(): number {
  return budgetMode === "performance" ? performanceTotalWebglContexts : maxTotalWebglContexts;
}

function trimHiddenToBudget(): void {
  const runtime = globalThis as typeof globalThis & { readonly __MOSHI_DISABLE_GPU_PIXEL_BUDGET__?: boolean };
  const usePixelBudget = runtime.__MOSHI_DISABLE_GPU_PIXEL_BUDGET__ !== true;
  const hiddenLimit = activeHiddenLimit();
  const pixelBudget = activeHiddenPixelBudget();
  // One retained canvas keeps a two-tab switch warm, even if that canvas alone exceeds the pixel budget.
  while (
    hidden.size > hiddenLimit
    || (usePixelBudget && hidden.size > 1 && hiddenPixels > pixelBudget)
  ) {
    const oldest = hidden.keys().next().value;
    if (!oldest) break;
    dropGpuRenderer(oldest);
  }
}

/** Switch live WebGL retention caps; immediately trims excess hidden contexts when tightening. */
export function setGpuBudgetMode(mode: "standard" | "performance"): void {
  if (budgetMode === mode) return;
  budgetMode = mode;
  trimHiddenToBudget();
  const totalLimit = activeTotalLimit();
  while (owners.size > totalLimit) {
    const oldest = hidden.keys().next().value;
    if (!oldest) break;
    dropGpuRenderer(oldest);
  }
}

function scheduleFrame(callback: () => void): () => void {
  if (typeof requestAnimationFrame === "function") {
    const id = requestAnimationFrame(callback);
    return () => cancelAnimationFrame(id);
  }
  let cancelled = false;
  queueMicrotask(() => {
    if (!cancelled) callback();
  });
  return () => {
    cancelled = true;
  };
}

function cancelPendingAtlasRebuild(): void {
  cancelScheduledAtlasRebuild?.();
  cancelScheduledAtlasRebuild = undefined;
}

function scheduleAtlasRebuild(): void {
  if (cancelScheduledAtlasRebuild) return;
  cancelScheduledAtlasRebuild = scheduleFrame(() => {
    cancelScheduledAtlasRebuild = undefined;
    rebuildSharedGpuAtlas("page-merge");
  });
}

/** Font fallback can change glyph pixels without changing the cell size or atlas cache key. */
export function refreshGpuFontMetrics(): void {
  // A pending page-merge recovery will also pick up the new font, and must count as recovery.
  if (!cancelScheduledAtlasRebuild) rebuildSharedGpuAtlas("font-change");
}

function rebuildSharedGpuAtlas(reason: "page-merge" | "font-change"): void {
  if (owners.size === 0) return;
  const shownEntries = [...owners.entries()]
    .filter(([terminal]) => !hidden.has(terminal))
    .map(([terminal, owner]) => ({
      terminal,
      onRendererChange: owner.onRendererChange,
      preferGpu: owner.preferGpu,
    }));

  // Drop every owner before attaching any again so xterm's CharAtlasCache releases the old atlas.
  // Refit shown panes once their renderer is settled, since the temporary DOM renderer can have a
  // different cell grid and resizing to it could clip the alternate screen.
  for (const terminal of [...owners.keys()]) {
    if (hidden.has(terminal)) dropGpuRenderer(terminal);
    else releaseGpuRenderer(terminal);
  }
  if (shownEntries.length === 0) return;

  if (reason === "page-merge") {
    const now = Date.now();
    atlasRebuildTimes = atlasRebuildTimes.filter((timestamp) => now - timestamp < atlasRebuildWindowMs);
    if (atlasRebuildTimes.length >= maxAtlasRebuildsInWindow) {
      failuresInARow = maxFailuresInARow;
      for (const { onRendererChange } of shownEntries) onRendererChange?.();
      return;
    }
    atlasRebuildTimes.push(now);
  }
  atlasRebuildCount += 1;

  for (const entry of shownEntries) {
    showGpuRenderer(entry.terminal, entry.onRendererChange, entry.preferGpu);
    if (owners.has(entry.terminal)) {
      repaint(entry.terminal);
    } else {
      entry.onRendererChange?.();
    }
  }
}

/**
 * Draws `terminal` with WebGL: the renderer it kept while hidden, or a new one. `onRendererChange`
 * runs after each attach and DOM fallback, including atlas rebuilds: cell sizes can differ,
 * so the caller refits.
 */
export function showGpuRenderer(terminal: Terminal, onRendererChange?: () => void, preferGpu = false): void {
  const existing = owners.get(terminal);
  if (existing) {
    existing.onRendererChange = onRendererChange;
    existing.preferGpu = preferGpu;
    if (!markGpuRendererShown(terminal)) return;
    // Refresh this terminal's rows without calling `clearTextureAtlas()`: in `@xterm/addon-webgl@0.18`
    // clearing the shared atlas wipes glyphs for every sibling terminal without clearing their models
    // (xterm#6014), leaks page glyph arrays (xterm#6216), and turns into a no-op after page 0 merges.
    repaint(terminal);
    return;
  }
  if (!preferGpu && failuresInARow >= maxFailuresInARow) return;
  // Free the context before allocating another. If all slots are visible, the new pane uses DOM.
  const totalLimit = activeTotalLimit();
  while (owners.size >= totalLimit) {
    const oldest = hidden.keys().next().value;
    if (!oldest) return;
    dropGpuRenderer(oldest);
  }
  let addon: WebglAddon | undefined;
  const disposables: { dispose(): void }[] = [];
  try {
    addon = new WebglAddon();
    const created = addon;
    disposables.push(created.onContextLoss(() => {
      const current = owners.get(terminal);
      if (current?.addon !== created) return;
      dropGpuRenderer(terminal);
    }));
    const onRemoveAtlas = (created as WebglAddonWithAtlasRemoval).onRemoveTextureAtlasCanvas?.(() => {
      if (owners.get(terminal)?.addon !== created) return;
      scheduleAtlasRebuild();
    });
    if (onRemoveAtlas) disposables.push(onRemoveAtlas);
    terminal.loadAddon(created);
    owners.set(terminal, { addon: created, onRendererChange, preferGpu, disposables });
    webglAttachCount += 1;
    failuresInARow = 0;
  } catch {
    failuresInARow += 1;
    for (const item of disposables) {
      try { item.dispose(); } catch { /* ignore */ }
    }
    try { addon?.dispose(); } catch { /* never activated */ }
  }
  if (owners.has(terminal)) onRendererChange?.();
}

function gpuCanvas(terminal: Terminal): HTMLCanvasElement | null | undefined {
  return terminal.element?.querySelector<HTMLCanvasElement>(".xterm-screen > canvas:not([class])");
}

export function gpuCanvasDevicePixels(terminal: Terminal): number | undefined {
  const canvas = gpuCanvas(terminal);
  return canvas ? canvas.width * canvas.height : undefined;
}

/** Claim a retained context during layout, before passive cleanups budget the outgoing panes. */
export function markGpuRendererShown(terminal: Terminal): boolean {
  const pixels = hidden.get(terminal);
  if (pixels === undefined) return false;
  hiddenPixels -= pixels;
  hidden.delete(terminal);
  return true;
}

/** The terminal went to the background: keep its renderer, letting go of the oldest past the limit. */
export function hideGpuRenderer(terminal: Terminal, devicePixels?: number): void {
  if (!owners.has(terminal)) return;
  const measured = devicePixels ?? gpuCanvasDevicePixels(terminal);
  const pixels = typeof measured === "number" && Number.isFinite(measured) && measured >= 0
    ? measured : hidden.get(terminal) ?? 0;
  markGpuRendererShown(terminal);
  hidden.set(terminal, pixels);
  hiddenPixels += pixels;
  trimHiddenToBudget();
}

/** Back to the DOM renderer now: a skin, GPU turned off in settings, or the terminal closing. */
export function dropGpuRenderer(terminal: Terminal): void {
  releaseGpuRenderer(terminal)?.onRendererChange?.();
}

function releaseGpuRenderer(terminal: Terminal): GpuOwner | undefined {
  markGpuRendererShown(terminal);
  const owner = owners.get(terminal);
  owners.delete(terminal);
  if (!owner) return;
  // xterm removes this canvas on dispose. Release the actual Chromium context before a new attach.
  const releaseContext = gpuCanvas(terminal)?.getContext("webgl2")?.getExtension("WEBGL_lose_context");
  for (const item of owner.disposables) {
    try { item.dispose(); } catch { /* ignore */ }
  }
  try {
    owner.addon.dispose();
  } catch {
    // The terminal was disposed first and took its addons with it.
  }
  releaseContext?.loseContext();
  return owner;
}

/** Every terminal back to DOM, and WebGL may be tried again (GPU turned off and on in settings). */
export function dropAllGpuRenderers(): void {
  cancelPendingAtlasRebuild();
  for (const terminal of [...owners.keys()]) dropGpuRenderer(terminal);
  failuresInARow = 0;
  atlasRebuildTimes = [];
}

/**
 * Redraws the terminal's visible rows without mutating the shared WebGL texture atlas.
 * Never calls `terminal.clearTextureAtlas()`, which wipes glyphs out from under sibling terminals
 * sharing the same `CharAtlasCache` entry in `@xterm/addon-webgl@0.18`.
 */
export function repaint(terminal: Terminal): void {
  try {
    terminal.refresh(0, Math.max(0, terminal.rows - 1));
  } catch {
    // A terminal being disposed has nothing to repaint.
  }
}

export function gpuRendererState(terminal: Terminal): "shown" | "hidden" | "none" {
  return !owners.has(terminal) ? "none" : hidden.has(terminal) ? "hidden" : "shown";
}

export function getGpuRendererMetrics() {
  return {
    shownCount: owners.size - hidden.size,
    hiddenCount: hidden.size,
    hiddenDevicePixels: hiddenPixels,
    webglAttachCount,
    atlasRebuildCount,
  } as const;
}

/** Tests only. */
export function resetGpuRendererForTests(): void {
  cancelPendingAtlasRebuild();
  for (const terminal of [...owners.keys()]) dropGpuRenderer(terminal);
  owners.clear();
  hidden.clear();
  webglAttachCount = 0;
  atlasRebuildCount = 0;
  failuresInARow = 0;
  atlasRebuildTimes = [];
  budgetMode = "standard";
}

registerGpuControls({ setGpuBudgetMode, dropAllGpuRenderers });
