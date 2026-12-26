// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { SwipeNavigator, swipeBlockedAt, swipeNavigationGestureEndMs, swipeNavigationThresholdPx } from "./swipe-navigation";

const free = (): boolean => false;

describe("SwipeNavigator", () => {
  it("goes back once when the fingers move right far enough, and swallows the momentum after it", () => {
    const swipe = new SwipeNavigator();
    let now = 0;
    const steps = [];
    for (let index = 0; index < 20; index += 1) steps.push(swipe.wheel(-12, 1, (now += 16), free));
    const navigations = steps.filter((step) => step.kind === "navigate");
    expect(navigations).toEqual([{ kind: "navigate", direction: "back" }]);
    // Progress shown on the way, growing toward the threshold.
    const progress = steps.filter((step) => step.kind === "progress").map((step) => step.kind === "progress" ? step.progress : 0);
    expect(progress.length).toBeGreaterThan(5);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    // Momentum keeps coming: still the same gesture, nothing more happens.
    expect(swipe.wheel(-30, 0, (now += 16), free)).toEqual({ kind: "none" });
    // A new gesture after the fingers rest can navigate again, forward this time.
    now += swipeNavigationGestureEndMs + 1;
    const forward = [];
    for (let travelled = 0; travelled <= swipeNavigationThresholdPx; travelled += 15) forward.push(swipe.wheel(15, 0, (now += 16), free));
    expect(forward.filter((step) => step.kind === "navigate")).toEqual([{ kind: "navigate", direction: "forward" }]);
  });

  it("respects the initial target after a vertical nudge and through the momentum tail", () => {
    const swipe = new SwipeNavigator();
    const asked: string[] = [];
    swipe.wheel(0, 1, 0, (direction) => { asked.push(direction); return true; });
    for (const [i, dx] of [-80, -75, 400].entries()) {
      expect(swipe.wheel(dx, 0, 16 * (i + 1), free)).toEqual({ kind: "none" });
    }
    expect(asked).toEqual(["back", "forward"]);
    expect(swipe.wheel(-160, 0, 400, free)).toEqual({ kind: "navigate", direction: "back" });
  });

  it("uses the original scroller's other direction if the gesture reverses at the edge", () => {
    const swipe = new SwipeNavigator();
    expect(swipe.wheel(-40, 0, 0, (direction) => direction === "forward").kind).toBe("progress");
    expect(swipe.wheel(200, 0, 16, free).kind).toBe("none");
  });

  it("leaves up-and-down scrolling alone, even when it drifts sideways later", () => {
    const swipe = new SwipeNavigator();
    let now = 0;
    for (let index = 0; index < 5; index += 1) expect(swipe.wheel(-2, 20, (now += 16), free)).toEqual({ kind: "none" });
    for (let index = 0; index < 30; index += 1) expect(swipe.wheel(-20, 0, (now += 16), free)).toEqual({ kind: "none" });
  });

  it("gives a swipe that starts where something scrolls sideways to that scrolling", () => {
    const swipe = new SwipeNavigator();
    let now = 0;
    const asked: string[] = [];
    for (let index = 0; index < 30; index += 1) {
      expect(swipe.wheel(-20, 0, (now += 16), (direction) => { asked.push(direction); return true; })).toEqual({ kind: "none" });
    }
    expect(asked).toEqual(["back", "forward"]);
  });

  it("does not navigate a swipe that stops short, and says when it ended", () => {
    const swipe = new SwipeNavigator();
    expect(swipe.wheel(-40, 0, 0, free)).toMatchObject({ kind: "progress", direction: "back" });
    expect(swipe.ended(100)).toBe(false);
    expect(swipe.ended(swipeNavigationGestureEndMs + 1)).toBe(true);
    // Coming back the other way past the start turns it into forward.
    expect(swipe.wheel(60, 0, 16, free)).toMatchObject({ kind: "progress", direction: "forward" });
  });
});

describe("swipeBlockedAt", () => {
  const scroller = (scrollLeft: number): HTMLElement => {
    const element = document.createElement("div");
    element.style.overflowX = "auto";
    Object.defineProperties(element, {
      scrollWidth: { value: 500 },
      clientWidth: { value: 200 },
      scrollLeft: { value: scrollLeft, writable: true },
    });
    document.body.append(element);
    return element;
  };

  it.each([
    { start: 4, end: 0, delta: -6, direction: "back" },
    { start: 296, end: 300, delta: 6, direction: "forward" },
  ])("keeps native scrolling when a small first delta reaches the $direction edge", ({ start, end, delta, direction }) => {
    const swipe = new SwipeNavigator();
    const element = scroller(start);
    expect(swipe.wheel(delta, 0, 0, (dir) => swipeBlockedAt(element, dir))).toEqual({ kind: "none" });
    element.scrollLeft = end;
    const remaining = Math.sign(delta) * 145;
    expect(swipe.wheel(remaining, 0, 16, free)).toEqual({ kind: "none" });
    expect(swipe.wheel(delta + remaining, 0, 400, (dir) => swipeBlockedAt(element, dir)))
      .toEqual({ kind: "navigate", direction });
  });

  it("blocks where a scroller can still move that way, and only that way", () => {
    const atStart = scroller(0);
    const child = document.createElement("span");
    atStart.append(child);
    expect(swipeBlockedAt(child, "back")).toBe(false);
    expect(swipeBlockedAt(child, "forward")).toBe(true);
    const atEnd = scroller(300);
    expect(swipeBlockedAt(atEnd, "back")).toBe(true);
    expect(swipeBlockedAt(atEnd, "forward")).toBe(false);
  });

  it("blocks on a Bot row, which has its own swipe, and where a spot opts out", () => {
    const row = document.createElement("div");
    row.dataset.swipeId = "c1";
    const button = document.createElement("button");
    row.append(button);
    document.body.append(row);
    expect(swipeBlockedAt(button, "back")).toBe(true);
    const quiet = document.createElement("div");
    quiet.setAttribute("data-no-swipe-navigation", "");
    document.body.append(quiet);
    expect(swipeBlockedAt(quiet, "forward")).toBe(true);
    expect(swipeBlockedAt(document.body, "back")).toBe(false);
  });
});
