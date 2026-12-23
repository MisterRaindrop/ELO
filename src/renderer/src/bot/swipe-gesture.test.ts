import { describe, expect, it } from "vitest";
import { resisted, restingOffset, swipeActionsWidth, SwipeTracker } from "./swipe-gesture";

describe("SwipeTracker", () => {
  it("moves the row with the fingers, one pixel for one pixel", () => {
    const tracker = new SwipeTracker();
    // Fingers moving left report a positive deltaX and carry the row left.
    expect(tracker.wheel("a", 4, 0, 0, 0)).toBe("pending");
    expect(tracker.wheel("a", 4, 0, 16, 0)).toBe(-8);
    expect(tracker.wheel("a", 10, 0, 32, 0)).toBe(-18);
    expect(tracker.wheel("a", -6, 0, 48, 0)).toBe(-12);
  });

  it("resists past the buttons instead of stopping dead", () => {
    expect(resisted(-100)).toBe(-100);
    expect(resisted(-(swipeActionsWidth + 40))).toBe(-(swipeActionsWidth + 10));
    expect(resisted(-(swipeActionsWidth + 80))).toBe(-(swipeActionsWidth + 20));
  });

  it("settles open past halfway and shut short of it when the fingers slow down", () => {
    const tracker = new SwipeTracker();
    for (let step = 0; step < 8; step += 1) tracker.wheel("a", 10, 0, step * 40, 0);
    expect(tracker.release(400)).toEqual({ rowId: "a", open: true });

    for (let step = 0; step < 5; step += 1) tracker.wheel("a", 10, 0, 1_000 + step * 40, 0);
    expect(tracker.release(1_400)).toEqual({ rowId: "a", open: false });
  });

  it("follows a flick in the way it was going, however short", () => {
    const tracker = new SwipeTracker();
    for (let step = 0; step < 3; step += 1) tracker.wheel("a", 10, 0, step * 8, 0);
    expect(tracker.release(20)).toEqual({ rowId: "a", open: true });

    // An open row flicked back toward shut closes, though it is still past halfway.
    for (let step = 0; step < 3; step += 1) tracker.wheel("a", -10, 0, 1_000 + step * 8, restingOffset(true));
    expect(tracker.release(1_020)).toEqual({ rowId: "a", open: false });
  });

  it("does not move a shut row right, so a swipe right only shuts an open one", () => {
    const tracker = new SwipeTracker();
    const steps = Array.from({ length: 10 }, (_, step) => tracker.wheel("a", -10, 0, step * 40, 0));
    expect(steps.filter((step) => typeof step === "number").every((step) => step === 0)).toBe(true);
    expect(tracker.release(400)).toEqual({ rowId: "a", open: false });

    for (let step = 0; step < 6; step += 1) tracker.wheel("a", -30, 0, 1_000 + step * 40, restingOffset(true));
    expect(tracker.release(1_400)).toEqual({ rowId: "a", open: false });
  });

  it("leaves an up-and-down gesture to the list, even when it drifts sideways later", () => {
    const tracker = new SwipeTracker();
    expect(tracker.wheel("a", 1, 8, 0, 0)).toBeUndefined();
    expect(tracker.wheel("a", 60, 2, 16, 0)).toBeUndefined();
    expect(tracker.release(40)).toBeUndefined();
  });

  it("starts over on another row or after a pause", () => {
    const tracker = new SwipeTracker();
    for (let step = 0; step < 5; step += 1) tracker.wheel("a", 10, 0, step * 16, 0);
    expect(tracker.wheel("b", 10, 0, 100, 0)).toBe(-10);
    expect(tracker.wheel("b", 10, 0, 1_000, 0)).toBe(-10);
  });

  it("follows a press-and-drag the same way", () => {
    const tracker = new SwipeTracker();
    tracker.press("a", 0, 0);
    expect(tracker.drag(-3, 0, 10)).toBe("pending");
    expect(tracker.drag(-90, 2, 20)).toBe(-93);
    expect(tracker.tracking).toBe(true);
    expect(tracker.release(400)).toEqual({ rowId: "a", open: true });
  });
});
