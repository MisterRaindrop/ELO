// @vitest-environment jsdom
import type { IBufferCell, Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { followTerminalSkinCells, isDarkTerminalBackground, updateTerminalSkinCells } from "./terminal-skin-cells";

afterEach(() => { document.body.replaceChildren(); });

function cell(chars: string, width = 1, inverse = false): IBufferCell {
  return { getChars: () => chars, getWidth: () => width, isInverse: () => Number(inverse), isInvisible: () => 0 } as IBufferCell;
}

function fixture(html: string, customCells?: IBufferCell[][]) {
  const container = document.createElement("div");
  container.innerHTML = `<div class="xterm-rows">${html}</div>`;
  document.body.append(container);
  const rows = [...container.querySelector(".xterm-rows")!.children];
  const lines = customCells ?? rows.map((row) => [...row.textContent!].map((text) => cell(text)));
  const getLine = vi.fn((y: number) => lines[y] ? { getCell: (x: number) => lines[y][x] } : undefined);
  const active = { type: "normal", viewportY: 0, getNullCell: () => cell(""), getLine };
  let render: ((range: { start: number; end: number }) => void) | undefined;
  const dispose = vi.fn();
  const terminal = {
    cols: 80, rows: rows.length, buffer: { active },
    onRender: (listener: typeof render) => { render = listener; return { dispose }; },
  } as unknown as Terminal;
  return { container, terminal, active, getLine, dispose,
    redraw: (start = 0, end = rows.length - 1) => render?.({ start, end }),
    spans: [...container.querySelectorAll("span")],
  };
}

describe("terminal background classification", () => {
  it.each(["#000000", "#1c1c1c", "#2e3436", "#404040", "rgb(28, 28, 28)", "rgba(32, 32, 32, 1)"])("recognizes dark neutral %s", (color) => {
    expect(isDarkTerminalBackground(color)).toBe(true);
  });
  it.each(["#ff3333", "#003f14", "#073642", "#707070", "transparent", "rgba(0, 0, 0, 0.4)", "rgba(0, 0, 0, 0)", "#ffffff", "invalid", "rgb(300, 0, 0)"])("preserves colored, light, translucent or invalid %s", (color) => {
    expect(isDarkTerminalBackground(color)).toBe(false);
  });
});

describe("terminal skin cell presentation", () => {
  it("removes palette and true-color dark blocks without changing their original style or text", () => {
    const test = fixture('<div><span class="xterm-bg-234" style="color: white">~</span><span style="background-color: #202020; color: gold"> dev </span><span style="background-color: #bb0000; color: white">WARN</span></div>');
    const style = document.createElement("style");
    style.textContent = ".xterm-bg-234 { background-color: #1c1c1c; }";
    test.container.append(style);
    const before = test.spans.map((span) => [span.textContent, span.getAttribute("style")]);
    updateTerminalSkinCells(test.terminal, test.container, "#201320");
    expect(test.spans.map((span) => span.hasAttribute("data-skin-clear-bg"))).toEqual([true, true, false]);
    expect(test.spans.map((span) => [span.textContent, span.getAttribute("style")])).toEqual(before);
  });

  it("preserves the cursor, selections, decorations and inverse-video cells", () => {
    const test = fixture('<div><span class="xterm-cursor" style="background-color: #202020">a</span><span class="xterm-decoration-top" style="background-color: #202020">b</span><span style="background-color: #202020">c</span><span style="background-color: #202020">d</span></div>', [[cell("a"), cell("b"), cell("c", 1, true), cell("d")]]);
    updateTerminalSkinCells(test.terminal, test.container, "#201320");
    expect(test.spans.map((span) => span.hasAttribute("data-skin-clear-bg"))).toEqual([false, false, false, true]);
  });

  it("handles merged CJK, emoji and combining cells without misclassifying subsequent inverse text", () => {
    const test = fixture('<div><span>中🙂é</span><span style="background-color: #202020">x</span><span style="background-color: #202020">y</span></div>', [[cell("中", 2), cell("", 0), cell("🙂", 2), cell("", 0), cell("é"), cell("x", 1, true), cell("y")]]);
    updateTerminalSkinCells(test.terminal, test.container, "#201320");
    expect(test.spans.map((span) => span.hasAttribute("data-skin-clear-bg"))).toEqual([false, false, true]);
  });

  it("fails closed when DOM and buffer text cannot be aligned", () => {
    const test = fixture('<div><span>unknown</span><span style="background-color: #202020">x</span></div>', [[cell("x")]]);
    updateTerminalSkinCells(test.terminal, test.container, "#201320");
    expect(test.container.querySelector("[data-skin-clear-bg]")).toBeNull();
  });

  it("protects text contrast after removing the background, including light skins", () => {
    const test = fixture('<div><span style="background-color: #202020; color: white">a</span><span style="background-color: #202020; color: black">b</span></div>');
    updateTerminalSkinCells(test.terminal, test.container, "#f8f6fa");
    expect(test.spans.map((span) => span.hasAttribute("data-skin-readable-fg"))).toEqual([true, false]);
    updateTerminalSkinCells(test.terminal, test.container, "#201320");
    expect(test.spans.map((span) => span.hasAttribute("data-skin-readable-fg"))).toEqual([false, true]);
  });

  it("restores previous blocks on alternate-screen entry and reapplies on return", () => {
    const test = fixture('<div><span style="background-color: #202020">~</span></div>');
    const stop = followTerminalSkinCells(test.terminal, test.container, "#201320");
    expect(test.spans[0].hasAttribute("data-skin-clear-bg")).toBe(true);
    test.active.type = "alternate"; test.redraw();
    expect(test.spans[0].hasAttribute("data-skin-clear-bg")).toBe(false);
    test.active.type = "normal"; test.redraw();
    expect(test.spans[0].hasAttribute("data-skin-clear-bg")).toBe(true);
    stop(); expect(test.dispose).toHaveBeenCalledOnce();
    expect(test.spans[0].hasAttribute("data-skin-clear-bg")).toBe(false);
    test.redraw(); expect(test.spans[0].hasAttribute("data-skin-clear-bg")).toBe(false);
  });

  it("only visits rendered rows and uses the scrolled viewport's buffer lines", () => {
    const test = fixture('<div><span style="background-color: #202020">a</span></div><div><span style="background-color: #202020">b</span></div>', [[cell("x")], [cell("a")], [cell("b", 1, true)]]);
    test.active.viewportY = 1;
    updateTerminalSkinCells(test.terminal, test.container, "#201320", 1, 1);
    expect(test.getLine.mock.calls).toEqual([[2]]);
    expect(test.spans[1].hasAttribute("data-skin-clear-bg")).toBe(false);
  });

  it("does not leave a transparency override behind when a span is repainted as an alert", () => {
    const test = fixture('<div><span style="background-color: #202020; color: white">~</span></div>');
    const stop = followTerminalSkinCells(test.terminal, test.container, "#201320");
    test.spans[0].style.backgroundColor = "#cc0000"; test.redraw();
    expect(test.spans[0].hasAttribute("data-skin-clear-bg")).toBe(false);
    expect(test.spans[0].style.backgroundColor).toBe("rgb(204, 0, 0)");
    stop();
  });

  it("reapplies after selection redraws that bypass onRender, leaving selected cells untouched", async () => {
    const test = fixture('<div><span style="background-color: #202020; color: white">ab</span></div>');
    const stop = followTerminalSkinCells(test.terminal, test.container, "#201320");
    const row = test.container.querySelector(".xterm-rows > div")!;
    row.innerHTML = '<span class="xterm-decoration-top" style="background-color: #202020; color: white">a</span><span style="background-color: #202020; color: white">b</span>';
    await Promise.resolve();
    expect([...row.children].map((span) => span.hasAttribute("data-skin-clear-bg"))).toEqual([false, true]);
    row.innerHTML = '<span style="background-color: #202020; color: white">ab</span>';
    await Promise.resolve();
    expect(row.firstElementChild!.hasAttribute("data-skin-clear-bg")).toBe(true);
    stop();
    row.innerHTML = '<span style="background-color: #202020; color: white">ab</span>';
    await Promise.resolve();
    expect(row.firstElementChild!.hasAttribute("data-skin-clear-bg")).toBe(false);
  });
});
