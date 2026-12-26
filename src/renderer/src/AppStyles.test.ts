import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const styles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
const shell = readFileSync(new URL("./shell/app-shell.css", import.meta.url), "utf8");
const terminal = readFileSync(new URL("./terminal/TerminalView.css", import.meta.url), "utf8");
const rail = readFileSync(new URL("./shell/activity-rail.css", import.meta.url), "utf8");
const panel = readFileSync(new URL("./session/session-hub.css", import.meta.url), "utf8");
const bot = readFileSync(new URL("./bot/bot-workspace.css", import.meta.url), "utf8");
const autopilot = readFileSync(new URL("./autopilot/autopilot.css", import.meta.url), "utf8");
const board = readFileSync(new URL("./workspace-board/WorkspaceBoard.css", import.meta.url), "utf8");

function rule(selector: string, source = styles): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return source.match(new RegExp(`${escaped}\\s*\\{([^}]*)}`, "s"))?.[1] ?? "";
}

describe("App workspace containment styles", () => {
  it("isolates xterm rows and measurement descendants from CJK contextual spacing", () => {
    // All hosts (including floating terminals and skin previews) use TerminalView.
    // Put these inherited properties on .xterm, above both .xterm-rows and helpers.
    const xterm = rule(".terminal-view .xterm", terminal);
    expect(xterm).toContain("text-spacing-trim: space-all;");
    expect(xterm).toContain("text-autospace: no-autospace;");
    // Retain ligature opt-in via the addon and xterm's per-glyph spacing compensation.
    expect(xterm).not.toContain("!important");
    expect(xterm).not.toMatch(/(?:letter-spacing|font-feature-settings)\s*:/);
    expect(terminal).not.toMatch(/\.xterm[^{}]*\*[^{}]*\{[^}]*letter-spacing\s*:/s);
  });

  it("keeps the workspace inside the window so the board owns vertical overflow", () => {
    expect(rule(".workspace")).toContain("height: 100%");
    expect(rule(".workspace")).toContain("min-height: 0");
    expect(rule(".workspace")).toContain("overflow: hidden");
    // The board is a sheet over the main area that respects the dynamic status bar height and clips its own content.
    expect(rule(".board-sheet", shell)).toContain("overflow: hidden");
    expect(rule(".board-sheet", shell)).toContain("bottom: var(--status-bar-height, 0px)");
  });

  it("hides the classic status bar row by default and restores 26px when opted in", () => {
    expect(rule(".hub-layout")).toContain("grid-template-rows: minmax(0, 1fr)");
    expect(rule(".hub-layout--classic-status-bar")).toContain("grid-template-rows: minmax(0, 1fr) 26px");
    expect(rule(".status-bar", shell)).toContain("grid-column: 1 / -1");
    expect(rule(".status-bar", shell)).toContain("height: 26px");
  });

  it("fits the spacious 284px sidebar next to a one-pixel divider without ActivityRail", () => {
    expect(rule(".hub-layout")).toContain("grid-template-columns: var(--sidebar-width, 284px) 1px minmax(0, 1fr)");
    expect(rule(".hub-sidebar-shell")).toContain("display: flex");
    expect(rule(".hub-sidebar-shell")).toContain("width: var(--sidebar-width, 284px)");
    expect(rule(".hub-sidebar-shell .session-hub")).toContain("flex: 1 1 var(--sidebar-panel-width, 284px)");
    expect(rule(".board-sheet", shell)).toContain("left: calc(var(--sidebar-width, 284px) + 1px)");
    expect(rule(".hub-layout--sidebar-hidden .board-sheet", shell)).toContain("left: 0");
  });

  it("clears the traffic lights in the sidebar titlebar and every main titlebar", () => {
    expect(rule(".hub-layout")).toContain("--traffic-light-inset: 84px");
    expect(rule(".session-hub__titlebar", panel)).toContain("padding-left: calc(var(--traffic-light-inset, 84px) - 12px)");
    expect(rule(".hub-layout--sidebar-hidden .workspace__titlebar", shell)).toContain("padding-left: var(--traffic-light-inset, 84px)");
    expect(rule(".hub-layout--sidebar-hidden .bot-chat__header:has(.bot-workspace__sidebar-toggle),\n.hub-layout--sidebar-hidden .bot-workspace__empty-header", bot)).toContain("padding-left: var(--traffic-light-inset, 84px)");
    expect(rule(".hub-layout--sidebar-hidden .ap-rail__header:has(.ap-rail__sidebar-toggle)", autopilot)).toContain("padding-left: var(--traffic-light-inset, 84px)");
    expect(rule(".hub-layout--sidebar-hidden .wb-header:has(.wb-header__sidebar-toggle)", board)).toContain("padding-left: var(--traffic-light-inset, 84px)");
  });

  it("never animates the column widths: dragging the divider follows the pointer, and the sidebar slides by transform", () => {
    expect(rule(".hub-layout")).not.toContain("transition");
    expect(styles).not.toMatch(/transition[^;]*grid-template-columns/);
    for (const sheet of [shell, bot, autopilot, board]) {
      expect(sheet).not.toMatch(/transition:[^;]*padding-left/);
    }
    expect(rule(".hub-layout--sidebar-hidden .hub-sidebar-shell")).toContain("transform: translateX(calc(-1 * var(--sidebar-width");
  });
});
