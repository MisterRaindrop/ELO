import type { Terminal } from "@xterm/xterm";
import { textCells, terminalCellSize } from "./terminal-cells";

const maxVisibleLines = 8;
const minAnchorDimensionPx = 1;
const overflowTolerancePx = 0.5;
const firstGraphemeSampleLength = 16;

export interface ImeCompositionLayoutController {
  sync: () => void;
  dispose: () => void;
}

interface ScreenMetrics {
  width: number;
  height: number;
  cellWidth: number;
  cellHeight: number;
}

function parsePixelValue(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function firstGraphemeCellWidth(text: string): number {
  if (!text || text.startsWith("\n") || text.startsWith("\r")) return 0;
  const cells = textCells(text.slice(0, firstGraphemeSampleLength));
  if (cells.length === 0) return 1;
  return cells.length >= 2 && cells[1] === "" ? 2 : 1;
}

function measureScreenMetrics(
  terminal: Terminal,
  screen: HTMLElement,
  compositionView: HTMLElement,
): ScreenMetrics {
  const cols = Math.max(1, terminal.cols || 1);
  const rows = Math.max(1, terminal.rows || 1);
  const rect = screen.getBoundingClientRect();
  const measuredBounds = {
    width: rect.width > 0 ? rect.width : screen.clientWidth,
    height: rect.height > 0 ? rect.height : screen.clientHeight,
  };
  const cell = terminalCellSize(terminal, measuredBounds);
  const fallbackFontSize =
    parsePixelValue(compositionView.style.fontSize) ||
    (typeof terminal.options?.fontSize === "number" && terminal.options.fontSize > 0
      ? terminal.options.fontSize
      : 13);
  const fallbackCellHeight =
    parsePixelValue(compositionView.style.lineHeight) ||
    parsePixelValue(compositionView.style.height) ||
    Math.ceil(fallbackFontSize * 1.2);
  const cellHeight = Number.isFinite(cell.height) && cell.height > 0 ? cell.height : fallbackCellHeight;
  const cellWidth =
    Number.isFinite(cell.width) && cell.width > 0 ? cell.width : Math.max(1, fallbackFontSize * 0.6);
  const width = measuredBounds.width > 0 ? measuredBounds.width : cols * cellWidth;
  const height = measuredBounds.height > 0 ? measuredBounds.height : rows * cellHeight;

  return { width, height, cellWidth, cellHeight };
}

function measureOverlayHeight(overlay: HTMLElement, fallbackHeight: number): number {
  const rectHeight = overlay.getBoundingClientRect().height;
  if (Number.isFinite(rectHeight) && rectHeight > 0) return rectHeight;
  if (overlay.offsetHeight > 0) return overlay.offsetHeight;
  if (overlay.scrollHeight > 0) return overlay.scrollHeight;
  return fallbackHeight;
}

/**
 * Decouples visible IME / macOS Dictation pre-edit rendering from xterm's `.composition-view`
 * and `.xterm-helper-textarea` anchor.
 *
 * - Keeps xterm's `.composition-view` single-line and invisible so xterm computes a compact,
 *   single-row anchor for `.xterm-helper-textarea` (macOS candidate window / Dictation popover).
 * - Renders the visible pre-edit text inside a sibling `.mh-composition-overlay` spanning the
 *   full width of `.xterm-screen`, using `text-indent` for line 1 and an inline `<span>`
 *   background so previously committed text to the left of the cursor stays visible.
 * - Handles viewport scroll offsets, double-width characters at the last column, and bottom-row
 *   overflow protection so dictation is never clipped by terminal or floating pane containers.
 */
export function attachImeCompositionLayout(
  terminal: Terminal,
  container: HTMLElement,
): ImeCompositionLayoutController {
  const screen = container.querySelector<HTMLElement>(".xterm-screen");
  const helpers = container.querySelector<HTMLElement>(".xterm-helpers");
  const compositionView = container.querySelector<HTMLElement>(".composition-view");
  const textarea =
    terminal.textarea ?? container.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea");

  if (!screen || !helpers || !compositionView || !textarea) {
    return { sync: () => undefined, dispose: () => undefined };
  }

  const doc = container.ownerDocument;
  const overlay = doc.createElement("div");
  overlay.className = "mh-composition-overlay";
  overlay.setAttribute("aria-hidden", "true");
  const overlayText = doc.createElement("span");
  overlayText.className = "mh-composition-text";
  overlay.append(overlayText);

  helpers.dataset.mhImeOverlay = "true";
  helpers.append(overlay);

  let disposed = false;
  let composing = false;
  let deferredSyncTimer: number | undefined;

  const hideOverlay = (): void => {
    overlay.classList.remove("active");
    delete overlay.dataset.clamped;
    overlay.style.removeProperty("top");
    overlay.style.removeProperty("max-height");
    overlay.style.removeProperty("--mh-ime-cursor-left");
    if (overlayText.textContent !== "") overlayText.textContent = "";
  };

  const sync = (): void => {
    if (disposed) return;

    const isActive = compositionView.classList.contains("active");
    const text = compositionView.textContent ?? "";
    if (!isActive) {
      composing = false;
      hideOverlay();
      return;
    }

    const metrics = measureScreenMetrics(terminal, screen, compositionView);
    const cols = Math.max(1, terminal.cols || 1);
    const rows = Math.max(1, terminal.rows || 1);
    const buffer = terminal.buffer?.active;

    let cursorX = 0;
    let viewportCursorRow = 0;
    let inViewport = true;

    if (buffer) {
      cursorX = Math.max(0, Math.min(buffer.cursorX, cols - 1));
      viewportCursorRow = buffer.baseY - buffer.viewportY + buffer.cursorY;
      inViewport = viewportCursorRow >= 0 && viewportCursorRow < rows;
    } else {
      const inlineLeft = parsePixelValue(compositionView.style.left);
      const inlineTop = parsePixelValue(compositionView.style.top);
      cursorX = Number.isFinite(inlineLeft)
        ? Math.max(0, Math.min(Math.round(inlineLeft / metrics.cellWidth), cols - 1))
        : 0;
      viewportCursorRow = Number.isFinite(inlineTop)
        ? Math.round(inlineTop / metrics.cellHeight)
        : 0;
      inViewport = viewportCursorRow >= 0 && viewportCursorRow < rows;
    }

    const rawCursorLeft = cursorX * metrics.cellWidth;
    const rawCursorTop = viewportCursorRow * metrics.cellHeight;

    // Keep the hidden textarea anchored to a compact single-row box at the real viewport cursor.
    const anchorLeft = inViewport
      ? Math.max(0, Math.min(rawCursorLeft, Math.max(0, metrics.width - metrics.cellWidth)))
      : 0;
    const anchorTop = inViewport
      ? Math.max(0, Math.min(rawCursorTop, Math.max(0, metrics.height - metrics.cellHeight)))
      : viewportCursorRow < 0
        ? 0
        : Math.max(0, metrics.height - metrics.cellHeight);
    const rawCompositionWidth = compositionView.getBoundingClientRect().width;
    const compactWidth =
      Number.isFinite(rawCompositionWidth) && rawCompositionWidth > 0
        ? rawCompositionWidth
        : metrics.cellWidth;
    const maxAnchorWidth = Math.max(metrics.cellWidth, metrics.width - anchorLeft);
    const anchorWidth = Math.max(
      minAnchorDimensionPx,
      Math.min(Math.max(metrics.cellWidth, compactWidth), maxAnchorWidth),
    );
    const anchorHeight = Math.max(minAnchorDimensionPx, metrics.cellHeight);

    textarea.style.left = `${anchorLeft}px`;
    textarea.style.top = `${anchorTop}px`;
    textarea.style.width = `${anchorWidth}px`;
    textarea.style.height = `${anchorHeight}px`;
    textarea.style.lineHeight = `${anchorHeight}px`;

    if (!text) {
      hideOverlay();
      return;
    }

    const fontFamily =
      (typeof terminal.options?.fontFamily === "string" && terminal.options.fontFamily) ||
      compositionView.style.fontFamily;
    const fontSize =
      typeof terminal.options?.fontSize === "number" && terminal.options.fontSize > 0
        ? `${terminal.options.fontSize}px`
        : compositionView.style.fontSize;
    if (fontFamily) overlay.style.fontFamily = fontFamily;
    if (fontSize) overlay.style.fontSize = fontSize;
    overlay.style.lineHeight = `${metrics.cellHeight}px`;

    const maxOverlayHeight = Math.max(
      metrics.cellHeight,
      Math.min(metrics.height, metrics.cellHeight * maxVisibleLines),
    );
    overlay.style.maxHeight = `${maxOverlayHeight}px`;

    if (overlayText.textContent !== text) overlayText.textContent = text;

    let initialTop: number;
    let initialIndent: number;

    if (inViewport) {
      const firstCharCells = firstGraphemeCellWidth(text);
      const minFirstLineWidth = firstCharCells * metrics.cellWidth;
      const remainingWidth = metrics.width - rawCursorLeft;

      if (firstCharCells > 0 && remainingWidth + overflowTolerancePx < minFirstLineWidth) {
        if (rawCursorTop + metrics.cellHeight * 2 <= metrics.height + overflowTolerancePx) {
          // Wide glyph does not fit in the final column: wrap cleanly to col 0 of the next row.
          initialTop = rawCursorTop + metrics.cellHeight;
          initialIndent = 0;
        } else {
          // On the bottom row with only 1 cell left: shift indent left enough to fit the glyph.
          initialTop = rawCursorTop;
          initialIndent = Math.max(0, metrics.width - minFirstLineWidth);
        }
      } else {
        initialTop = rawCursorTop;
        initialIndent = Math.max(
          0,
          Math.min(rawCursorLeft, Math.max(0, metrics.width - metrics.cellWidth)),
        );
      }
    } else {
      initialTop = viewportCursorRow < 0 ? 0 : Math.max(0, metrics.height - metrics.cellHeight);
      initialIndent = 0;
    }

    overlay.classList.add("active");
    overlay.dataset.clamped = "false";
    overlay.style.setProperty("--mh-ime-cursor-left", `${initialIndent}px`);
    overlay.style.top = `${initialTop}px`;

    const measuredHeight = measureOverlayHeight(overlay, metrics.cellHeight);
    if (initialTop + measuredHeight > metrics.height + overflowTolerancePx) {
      overlay.dataset.clamped = "true";
      overlay.style.setProperty("--mh-ime-cursor-left", "0px");
      const clampedHeight = measureOverlayHeight(overlay, measuredHeight);
      const clampedTop = Math.max(0, metrics.height - clampedHeight);
      overlay.style.top = `${clampedTop}px`;
    }

    if (overlay.scrollHeight > overlay.clientHeight) {
      overlay.scrollTop = overlay.scrollHeight;
    }
  };

  const scheduleDeferredSync = (): void => {
    if (disposed) return;
    if (deferredSyncTimer !== undefined) window.clearTimeout(deferredSyncTimer);
    deferredSyncTimer = window.setTimeout(() => {
      deferredSyncTimer = undefined;
      sync();
    }, 0);
  };

  const abortController = new AbortController();
  const listenerOptions = { signal: abortController.signal };

  textarea.addEventListener(
    "compositionstart",
    () => {
      composing = true;
      sync();
      scheduleDeferredSync();
    },
    listenerOptions,
  );
  textarea.addEventListener(
    "compositionupdate",
    () => {
      composing = true;
      sync();
      scheduleDeferredSync();
    },
    listenerOptions,
  );
  textarea.addEventListener(
    "compositionend",
    () => {
      composing = false;
      sync();
    },
    listenerOptions,
  );

  const mutationObserver = new MutationObserver(() => {
    sync();
  });
  mutationObserver.observe(compositionView, {
    attributes: true,
    attributeFilter: ["class", "style"],
    childList: true,
    characterData: true,
    subtree: true,
  });

  const syncIfActive = (): void => {
    if (composing || compositionView.classList.contains("active") || overlay.classList.contains("active")) {
      sync();
    }
  };

  const renderDisposable = terminal.onRender?.(syncIfActive);
  const scrollDisposable = terminal.onScroll?.(syncIfActive);
  const resizeDisposable = terminal.onResize?.(syncIfActive);

  const resizeObserver =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {
          syncIfActive();
        })
      : undefined;
  resizeObserver?.observe(screen);

  return {
    sync,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (deferredSyncTimer !== undefined) {
        window.clearTimeout(deferredSyncTimer);
        deferredSyncTimer = undefined;
      }
      abortController.abort();
      mutationObserver.disconnect();
      resizeObserver?.disconnect();
      renderDisposable?.dispose();
      scrollDisposable?.dispose();
      resizeDisposable?.dispose();
      overlay.remove();
      delete helpers.dataset.mhImeOverlay;
    },
  };
}
