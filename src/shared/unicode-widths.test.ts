// @vitest-environment jsdom

import { Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";
import { modernUnicodeWidths } from "./unicode-widths";

// xterm probes for a canvas at import time. jsdom has no drawing context,
// and these tests use the real terminal buffer without opening a display.
const canvasProbe = vi.hoisted(() => vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null));
canvasProbe.mockRestore();

async function cursorAfter(terminal: Terminal, text: string): Promise<number> {
  await new Promise<void>((resolve) => terminal.write(`\x1b[H\x1b[2K${text}`, resolve));
  return terminal.buffer.active.cursorX;
}

describe("modernUnicodeWidths", () => {
  it("gives each character the cells tmux 3.6 gives it, where xterm's built-in table does not", async () => {
    const terminal = new Terminal({ cols: 80, rows: 4, allowProposedApi: true });
    terminal.unicode.register(modernUnicodeWidths);
    terminal.unicode.activeVersion = modernUnicodeWidths.version;
    // Measured in tmux 3.6a: the cursor column right after printing each one.
    const tmux: Record<string, number> = {
      "✅": 2, "🚀": 2, "⚠️": 2, "✻": 1, "⏺": 1, "中": 2, "👍🏻": 2, "❯": 1,
      "👨‍👩‍👧": 2, "1️⃣": 2, "❤️": 2, "☺️": 2, "🇨🇳": 2, "©️": 2,
    };
    for (const [text, cells] of Object.entries(tmux)) expect(await cursorAfter(terminal, text), text).toBe(cells);
    expect(await cursorAfter(terminal, "✅ done")).toBe(7);
    expect(await cursorAfter(terminal, "🇨🇳🇺🇸")).toBe(4);
    expect(await cursorAfter(terminal, "a👨‍👩‍👧b")).toBe(4);
    expect(await cursorAfter(terminal, "é")).toBe(1);
    expect(await cursorAfter(terminal, "한글")).toBe(4);
    expect(await cursorAfter(terminal, "ab​c")).toBe(3);
    terminal.dispose();
  });

  it("is what xterm gets wrong by default", async () => {
    const terminal = new Terminal({ cols: 80, rows: 4 });
    expect(await cursorAfter(terminal, "✅")).toBe(1);
    terminal.dispose();
  });
});
