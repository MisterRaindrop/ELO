// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { overlayOverTerminals, terminalAreaVisible, type TerminalAreaState } from "./terminal-exposure";

const shown: TerminalAreaState = { windowFocused: true, windowVisible: true, botMode: false, page: false, newSession: false, dialogs: [false, undefined] };

/** Puts elements with these classes at these places (jsdom lays nothing out). */
function place(rects: Record<string, [left: number, top: number, right: number, bottom: number]>): void {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const entry = Object.entries(rects).find(([selector]) => this.matches(selector));
    const [left, top, right, bottom] = entry?.[1] ?? [0, 0, 0, 0];
    return { left, top, right, bottom, width: right - left, height: bottom - top, x: left, y: top, toJSON: () => ({}) } as DOMRect;
  });
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("whether the terminal area is seen", () => {
  it("needs a focused window on screen with nothing over the terminals", () => {
    expect(terminalAreaVisible(shown)).toBe(true);
    for (const covered of [
      { windowFocused: false }, { windowVisible: false }, { botMode: true }, { page: true }, { newSession: true },
      { dialogs: [false, { request: 1 }] }, { dialogs: [true] },
    ]) expect(terminalAreaVisible({ ...shown, ...covered }), JSON.stringify(covered)).toBe(false);
  });

  it("counts a modal only while it is on screen, not one kept in a hidden view", () => {
    document.body.innerHTML = `
      <main class="bot-workspace" hidden><div class="bot-modal-backdrop"><section role="dialog" aria-modal="true"></section></div></main>
      <section class="terminal-workspace" aria-hidden="true"><div role="dialog" aria-modal="true"></div></section>
      <div inert><div class="dialog-backdrop"></div></div>
      <div style="display: none"><div role="dialog" aria-modal="true"></div></div>
      <section class="workspace"><div class="workspace__content workspace__content--terminal"></div></section>`;
    expect(overlayOverTerminals()).toBe(false);
    document.body.insertAdjacentHTML("beforeend", '<div class="bot-modal-backdrop"><section role="dialog" aria-modal="true"></section></div>');
    expect(overlayOverTerminals()).toBe(true);
  });

  it("counts a menu, popover or hover card only where it lies over the terminals", () => {
    document.body.innerHTML = `
      <aside class="activity-panel"><div role="menu" class="in-sidebar"></div></aside>
      <section class="workspace"><div class="workspace__content workspace__content--terminal"></div></section>`;
    place({ ".workspace__content--terminal": [300, 0, 1200, 800], ".in-sidebar": [10, 10, 250, 200], ".activity-hover": [310, 40, 610, 300] });
    expect(overlayOverTerminals()).toBe(false);
    document.body.insertAdjacentHTML("beforeend", '<div class="activity-hover" role="tooltip"></div>');
    expect(overlayOverTerminals()).toBe(true);
  });
});
