import type { Terminal } from "@xterm/xterm";
import { refreshGpuFontMetrics, repaint } from "./terminal-gpu";

/** Private xterm 5 adapter: keep version-dependent access confined to this file. */
type MetricsTerminal = Terminal & {
  _core?: {
    _isDisposed?: boolean;
    _charSizeService?: { measure?: unknown };
    _renderService?: {
      handleCharSizeChanged?: unknown;
      _renderer?: { value?: { _widthCache?: { clear?: unknown } } };
    };
  };
};

function attempt(action: () => void): void {
  try { action(); } catch { /* Disposed renderers and changed private APIs are best-effort. */ }
}

function isDisposed(terminal: Terminal): boolean {
  // Unmount/addon disposal is the primary guard; also tolerate direct core disposal.
  try { return (terminal as MetricsTerminal)._core?._isDisposed === true; } catch { return true; }
}

function remeasure(terminal: Terminal): void {
  attempt(() => {
    const cache = (terminal as MetricsTerminal)._core?._renderService?._renderer?.value?._widthCache;
    if (typeof cache?.clear === "function") cache.clear();
  });
  attempt(() => {
    const service = (terminal as MetricsTerminal)._core?._charSizeService;
    if (typeof service?.measure === "function") service.measure();
  });
  attempt(() => {
    const service = (terminal as MetricsTerminal)._core?._renderService;
    // A fallback CJK font can change while the measured ASCII W stays identical.
    // Force DOM default-spacing/cache updates even if measure emitted no size change.
    if (typeof service?.handleCharSizeChanged === "function") service.handleCharSizeChanged();
  });
}

interface MetricsEntry {
  terminal: Terminal;
  fit(): void;
  fontSignature: string;
  metricsSignature: string;
}

interface FontObserver {
  entries: Set<MetricsEntry>;
  schedule(): void;
  dispose(): void;
}

const observers = new WeakMap<FontFaceSet, FontObserver>();

function terminalFontOptionsSignature(terminal: Terminal): string {
  const options = (terminal as Terminal & { options?: Terminal["options"] }).options;
  if (!options) return "";
  return [options.fontFamily, options.fontSize, options.fontWeight, options.fontWeightBold].join("\u0000");
}

function loadedFontSignature(fonts: FontFaceSet, terminal: Terminal): string {
  const faces: string[] = [];
  try {
    for (const face of fonts as unknown as Iterable<FontFace>) {
      if (face.status !== "loaded") continue;
      faces.push([face.family, face.style, face.weight, face.stretch, face.unicodeRange].join("\u0001"));
    }
  } catch {
    // Some test/document implementations expose FontFaceSet as an EventTarget only.
  }
  faces.sort();
  return [terminalFontOptionsSignature(terminal), fonts.status, ...faces].join("\u0002");
}

function fontMetricsSignature(terminal: Terminal): string {
  const service = (terminal as MetricsTerminal)._core?._charSizeService as { width?: unknown; height?: unknown } | undefined;
  return [terminalFontOptionsSignature(terminal), service?.width, service?.height].join("\u0000");
}

function observeFonts(fonts: FontFaceSet): FontObserver {
  const entries = new Set<MetricsEntry>();
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (): void => {
    if (disposed || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      const changed: MetricsEntry[] = [];
      for (const entry of entries) {
        if (isDisposed(entry.terminal)) continue;
        const nextFontSignature = loadedFontSignature(fonts, entry.terminal);
        const metricsBefore = fontMetricsSignature(entry.terminal);
        if (nextFontSignature === entry.fontSignature && metricsBefore === entry.metricsSignature) continue;
        remeasure(entry.terminal);
        const nextMetricsSignature = fontMetricsSignature(entry.terminal);
        if (nextFontSignature === entry.fontSignature && nextMetricsSignature === entry.metricsSignature) continue;
        entry.fontSignature = nextFontSignature;
        entry.metricsSignature = nextMetricsSignature;
        changed.push(entry);
      }
      if (changed.length > 0) {
        // Rebuild shared WebGL atlases together so glyphs rendered with fallback fonts expire.
        refreshGpuFontMetrics();
      }
      for (const entry of changed) {
        if (!entries.has(entry) || isDisposed(entry.terminal)) continue;
        attempt(() => entry.fit());
        if (entries.has(entry) && !isDisposed(entry.terminal)) {
          repaint(entry.terminal);
        }
      }
    }, 0);
  };
  fonts.addEventListener("loadingdone", schedule);
  if (typeof fonts.ready?.then === "function") {
    void fonts.ready.then(schedule, () => undefined);
  }
  return {
    entries,
    schedule,
    dispose(): void {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      fonts.removeEventListener("loadingdone", schedule);
      observers.delete(fonts);
    },
  };
}

/**
 * Attach after open(). Use the view's resize controller for `fit` so unchanged
 * cell grids never cause PTY resize reports. The addon also unsubscribes if the
 * terminal is disposed before its view unmounts.
 */
export function attachXtermFontMetrics(terminal: Terminal, fit: () => void): () => void {
  const fonts = terminal.element?.ownerDocument.fonts;
  if (
    !fonts
    || typeof fonts.addEventListener !== "function"
    || typeof fonts.removeEventListener !== "function"
    || isDisposed(terminal)
  ) return () => undefined;
  let observer = observers.get(fonts);
  if (!observer) {
    observer = observeFonts(fonts);
    observers.set(fonts, observer);
  }
  const entry: MetricsEntry = {
    terminal,
    fit,
    fontSignature: loadedFontSignature(fonts, terminal),
    metricsSignature: fontMetricsSignature(terminal),
  };
  const subscription = observer;
  subscription.entries.add(entry);
  let disposed = false;
  const addon = {
    activate(): void {},
    dispose(): void {
      if (disposed) return;
      disposed = true;
      subscription.entries.delete(entry);
      if (subscription.entries.size === 0) subscription.dispose();
    },
  };
  terminal.loadAddon(addon);
  return () => addon.dispose();
}

/** Notify the shared observer after xterm's font family, size, or weight options change. */
export function notifyXtermFontMetricsChanged(terminal: Terminal): void {
  const fonts = terminal.element?.ownerDocument.fonts;
  if (!fonts) return;
  observers.get(fonts)?.schedule();
}
