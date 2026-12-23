import { describe, expect, it } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { TerminalLinkGesture } from "./terminal-link-interaction";
import { FileLinkProvider } from "./FileLinkProvider";
import { WrappedWebLinkProvider } from "./WrappedWebLinkProvider";
import type { ILink } from "@xterm/xterm";
import { vi } from "vitest";
import headless from "@xterm/headless";

const mouse = (x: number, metaKey = false, button = 0, extra: Partial<MouseEvent> = {}): MouseEvent =>
  ({ button, metaKey, altKey: false, ctrlKey: false, clientX: x, clientY: 10, preventDefault: vi.fn(), ...extra }) as unknown as MouseEvent;

describe("terminal link gestures", () => {
  it("permits plain and Cmd primary clicks, suppresses drags even after returning to the origin", () => {
    const gesture = new TerminalLinkGesture();
    gesture.begin(mouse(10));
    gesture.end(mouse(13));
    expect(gesture.canActivate(mouse(13))).toBe(true);
    gesture.begin(mouse(10, true));
    expect(gesture.canActivate(mouse(10, true))).toBe(true);
    gesture.move(mouse(14));
    gesture.move(mouse(10));
    gesture.end(mouse(10));
    expect(gesture.canActivate(mouse(10))).toBe(false);
    gesture.begin(mouse(10));
    expect(gesture.canActivate(mouse(10, false, 1))).toBe(false);
    expect(gesture.canActivate(mouse(10, false, 0, { altKey: true }))).toBe(false);
    expect(gesture.canActivate(mouse(10, false, 0, { ctrlKey: true }))).toBe(false);
  });

  it("tracks active hovered link targets and clears hover and drag state on leave or reset", () => {
    const gesture = new TerminalLinkGesture();
    const open = vi.fn();
    gesture.hover({ kind: "file", displayText: "src/a.ts:10", copyText: "file:///repo/src/a.ts:10", open });
    expect(gesture.hovered).toBe(true);
    expect(gesture.hoveredLink).toEqual({ kind: "file", displayText: "src/a.ts:10", copyText: "file:///repo/src/a.ts:10", open });

    // A bare hover() call clears any prior hovered target instead of leaking stale metadata.
    gesture.hover();
    expect(gesture.hovered).toBe(true);
    expect(gesture.hoveredLink).toBeUndefined();

    gesture.hover({ kind: "url", url: "https://example.test/docs" });
    gesture.leave();
    expect(gesture.hovered).toBe(false);
    expect(gesture.hoveredLink).toBeUndefined();

    gesture.hover({ kind: "url", url: "https://example.test/docs" });
    gesture.begin(mouse(10));
    gesture.move(mouse(25));
    expect(gesture.canActivate(mouse(25))).toBe(false);
    gesture.reset();
    expect(gesture.hovered).toBe(false);
    expect(gesture.hoveredLink).toBeUndefined();
    expect(gesture.canActivate(mouse(25))).toBe(true);
  });

  it.each(["file", "url"])("shares hover state and drag suppression with %s links", async (kind) => {
    const terminal = new headless.Terminal({ cols: 80, rows: 4, allowProposedApi: true });
    await new Promise<void>((accept) => terminal.write(kind === "file" ? "docs/a.html" : "https://example.com/page", accept));
    const gesture = new TerminalLinkGesture();
    const open = vi.fn();
    const renderer = terminal as unknown as Terminal;
    const provider = kind === "file"
      ? new FileLinkProvider(renderer, async () => ({ "docs/a.html": "/repo/docs/a.html" }), () => "/repo", open, gesture)
      : new WrappedWebLinkProvider(renderer, open, gesture);
    const links = await new Promise<ILink[] | undefined>((accept) => provider.provideLinks(1, accept));
    const link = links![0];
    link.hover?.(mouse(10), link.text);
    expect(gesture.hovered).toBe(true);
    for (const metaKey of [false, true]) {
      gesture.begin(mouse(10, metaKey)); gesture.end(mouse(10, metaKey));
      link.activate(mouse(10, metaKey), link.text);
    }
    expect(open).toHaveBeenCalledTimes(2);
    gesture.begin(mouse(10)); gesture.move(mouse(15)); gesture.end(mouse(15));
    link.activate(mouse(15), link.text);
    expect(open).toHaveBeenCalledTimes(2);
    link.leave?.(mouse(10), link.text);
    expect(gesture.hovered).toBe(false);
    terminal.dispose();
  });
});
