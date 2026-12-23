import type { Terminal } from "@xterm/xterm";
import { contrast } from "../skins/skin-art";

const clearBackground = "data-skin-clear-bg";
const readableText = "data-skin-readable-fg";
const markedCells = `[${clearBackground}], [${readableText}]`;
type BufferView = Pick<Terminal, "buffer" | "cols" | "rows">;

function opaqueRgb(value: string): [number, number, number] | undefined {
  const hex = /^#([\da-f]{6})(?:ff)?$/i.exec(value);
  if (hex) return [0, 2, 4].map((index) => Number.parseInt(hex[1].slice(index, index + 2), 16)) as [number, number, number];
  const rgb = /^rgba?\(\s*(\d+)\s*[, ]\s*(\d+)\s*[, ]\s*(\d+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i.exec(value);
  if (!rgb || (rgb[4] !== undefined && Number(rgb[4]) !== 1)) return undefined;
  const channels = rgb.slice(1, 4).map(Number);
  return channels.every((channel) => channel <= 255) ? channels as [number, number, number] : undefined;
}

export function isDarkTerminalBackground(value: string): boolean {
  const channels = opaqueRgb(value);
  // Only black / near-neutral charcoal, not blue/green/red warning panels.
  return Boolean(channels && Math.max(...channels) <= 64 && Math.max(...channels) - Math.min(...channels) <= 16);
}

function restoreCells(root: Element): void {
  root.querySelectorAll(markedCells).forEach((cell) => {
    cell.removeAttribute(clearBackground);
    cell.removeAttribute(readableText);
  });
}

/**
 * Presentation-only adapter for xterm 5's DOM renderer. Never rewrite PTY data,
 * palette entries (also used by foregrounds), buffer cells, or shell settings.
 * A future non-DOM renderer safely leaves the program's backgrounds intact.
 */
export function updateTerminalSkinCells(terminal: BufferView, container: HTMLElement, base: string, start = 0, end = terminal.rows - 1): void {
  const rows = container.querySelector(".xterm-rows")?.children;
  const view = container.ownerDocument.defaultView;
  if (!rows || !view) return;
  const first = Math.max(0, start), last = Math.min(end, rows.length - 1);
  const buffer = terminal.buffer.active;
  if (buffer.type !== "normal") {
    for (let row = first; row <= last; row++) restoreCells(rows[row]);
    return; // Editors, pagers and other alternate-screen TUIs.
  }
  const cell = buffer.getNullCell();
  // Read styles BEFORE mutating attributes so we never trigger a read-after-write forced style recalc.
  // Cache resolved xterm-bg-N class colors per pass, and avoid getComputedStyle when inline styles are directly parseable.
  const paletteBgCache = new Map<string, string>();
  const desired = new Map<HTMLElement, boolean>();
  const existingMarked: HTMLElement[] = [];
  for (let row = first; row <= last; row++) {
    const line = buffer.getLine(buffer.viewportY + row);
    const rowChildren = rows[row].children;
    let column = 0;
    let aligned = Boolean(line);
    for (const child of rowChildren) {
      if (!(child instanceof view.HTMLElement)) continue;
      if (child.hasAttribute(clearBackground) || child.hasAttribute(readableText)) {
        existingMarked.push(child);
      }
      if (!aligned || child.tagName !== "SPAN") {
        aligned = false;
        continue;
      }
      const span = child as HTMLElement;
      let remaining = span.textContent?.length ?? 0, inverse = false;
      // DOM spans can merge several cells, including CJK and combining marks.
      // Match their UTF-16 text to public buffer cells; fail closed on mismatch.
      while (remaining > 0 && column < terminal.cols) {
        const current = line!.getCell(column, cell);
        if (!current) break;
        const width = current.getWidth();
        column += Math.max(width, 1);
        if (!width) continue;
        inverse ||= Boolean(current.isInverse());
        remaining -= current.isInvisible() ? 1 : (current.getChars().length || 1);
      }
      if (remaining !== 0) {
        aligned = false;
        continue;
      }
      if (inverse || span.classList.contains("xterm-cursor") || span.classList.contains("xterm-decoration-top")) continue;
      let bgColor = span.style.backgroundColor;
      let paletteClass: string | undefined;
      if (!bgColor) {
        for (const name of span.classList) {
          if (/^xterm-bg-\d+$/.test(name)) { paletteClass = name; break; }
        }
        if (!paletteClass) continue;
      }
      let computed: CSSStyleDeclaration | undefined;
      if (paletteClass) {
        const cachedBg = paletteBgCache.get(paletteClass);
        if (cachedBg !== undefined) {
          bgColor = cachedBg;
        } else {
          // If the span already carries our clearBackground attribute, reading its computed bg
          // would see transparent; temporarily defer to inline/computed after clearing only if needed.
          if (span.hasAttribute(clearBackground)) {
            span.removeAttribute(clearBackground);
          }
          computed = view.getComputedStyle(span);
          bgColor = computed.backgroundColor;
          paletteBgCache.set(paletteClass, bgColor);
        }
      }
      if (!isDarkTerminalBackground(bgColor)) continue;
      let fgColor = span.style.color;
      if (!fgColor || !opaqueRgb(fgColor)) {
        if (span.hasAttribute(readableText)) span.removeAttribute(readableText);
        computed ??= view.getComputedStyle(span);
        fgColor = computed.color;
      }
      const foreground = opaqueRgb(fgColor);
      const hex = foreground && `#${foreground.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
      desired.set(span, Boolean(hex && contrast(hex, base) < 4.5));
    }
  }
  // Apply minimal DOM diffs: remove stale attributes only where no longer desired, set only where missing.
  for (const el of existingMarked) {
    const wantReadable = desired.get(el);
    if (wantReadable === undefined) {
      el.removeAttribute(clearBackground);
      el.removeAttribute(readableText);
    } else if (!wantReadable && el.hasAttribute(readableText)) {
      el.removeAttribute(readableText);
    }
  }
  for (const [span, readable] of desired) {
    if (!span.hasAttribute(clearBackground)) span.setAttribute(clearBackground, "");
    if (readable && !span.hasAttribute(readableText)) span.setAttribute(readableText, "");
  }
}

export function followTerminalSkinCells(terminal: Terminal, container: HTMLElement, base: string): () => void {
  let disposed = false;
  // Selection/focus can repaint DOM rows without emitting xterm.onRender.
  // Watch child replacement only, never our attributes, to avoid a feedback loop.
  const observer = new MutationObserver((records) => {
    if (disposed) return;
    const rows = container.querySelector(".xterm-rows");
    if (!rows) return;
    const children = [...rows.children];
    let first = children.length, last = -1;
    for (const record of records) {
      if (record.target === rows) { first = 0; last = children.length - 1; break; }
      let row: Node | null = record.target;
      while (row && row.parentNode !== rows) row = row.parentNode;
      const index = children.indexOf(row as Element);
      if (index >= 0) { first = Math.min(first, index); last = Math.max(last, index); }
    }
    if (last >= first) updateTerminalSkinCells(terminal, container, base, first, last);
  });
  observer.observe(container, { childList: true, subtree: true });
  const listener = terminal.onRender(({ start, end }) => {
    if (!disposed) {
      updateTerminalSkinCells(terminal, container, base, start, end);
    }
  });
  updateTerminalSkinCells(terminal, container, base);
  return () => {
    disposed = true;
    listener.dispose();
    observer.disconnect();
    restoreCells(container);
  };
}
