import { describe, expect, it } from "vitest";
import type { TerminalSplitLayout, TerminalSplitNode } from "../../../shared/contracts";
import {
  closeSuccessor, dividers, equalize, insertLeaf, isPaneDropNoOp, layoutWithout, leafIds, mergeLoadedLayouts, moveSessionToPane, neighbor, paneDropSide,
  paneRects, removeLeaf, setRatio, splitLeaf,
} from "./split-layout";

const leaf = (leafId: string): TerminalSplitNode => ({ type: "leaf", leafId });

// a | b      a's right half split down:  a | b
//                                           ---
//                                            c
const abc = splitLeaf(splitLeaf(leaf("a"), "a", "b", "vertical"), "b", "c", "horizontal");

describe("terminal split tree", () => {
  it("puts the new pane right of (vertical) or below (horizontal) the one split, half and half", () => {
    expect(abc).toEqual({
      type: "split", direction: "vertical", ratio: 0.5, first: leaf("a"),
      second: { type: "split", direction: "horizontal", ratio: 0.5, first: leaf("b"), second: leaf("c") },
    });
    expect(leafIds(abc)).toEqual(["a", "b", "c"]);
    expect(paneRects(abc)).toEqual({
      a: { left: 0, top: 0, width: 0.5, height: 1 },
      b: { left: 0.5, top: 0, width: 0.5, height: 0.5 },
      c: { left: 0.5, top: 0.5, width: 0.5, height: 0.5 },
    });
  });

  it("closing a pane gives its space to the sibling", () => {
    expect(removeLeaf(abc, "b")).toEqual({ type: "split", direction: "vertical", ratio: 0.5, first: leaf("a"), second: leaf("c") });
    expect(removeLeaf(leaf("a"), "a")).toBeUndefined();
  });

  it("moves the focus to the pane touching the freed edge, as Orca does", () => {
    // Closing a: the right half touches a's edge with b and c; reading order picks b.
    expect(closeSuccessor(abc, "a")).toBe("b");
    expect(closeSuccessor(abc, "c")).toBe("b");
    // Closing the right one of a | (b over c) inside a vertical split… the nearest leaf on that side.
    const wide = splitLeaf(splitLeaf(leaf("a"), "a", "b", "vertical"), "b", "c", "vertical");
    expect(closeSuccessor(wide, "c")).toBe("b");
    expect(layoutWithout({ root: abc, activeLeafId: "a" }, "a")).toEqual({ root: removeLeaf(abc, "a"), activeLeafId: "b" });
    expect(layoutWithout({ root: abc, activeLeafId: "c", expandedLeafId: "b" }, "b")).toEqual({ root: removeLeaf(abc, "b"), activeLeafId: "c" });
  });

  it("finds the neighbour on each side by shared edge", () => {
    expect(neighbor(abc, "a", "right")).toBe("b");
    expect(neighbor(abc, "c", "left")).toBe("a");
    expect(neighbor(abc, "b", "down")).toBe("c");
    expect(neighbor(abc, "c", "up")).toBe("b");
    expect(neighbor(abc, "a", "left")).toBeUndefined();
  });

  it("keeps each side of a dragged divider at least 50px, and splits a tiny area evenly", () => {
    const moved = setRatio(abc, [], 0.01, 1000);
    expect(moved.type === "split" && moved.ratio).toBe(0.05);
    const nested = setRatio(abc, ["second"], 0.9, 1000);
    expect(nested.type === "split" && nested.second.type === "split" && nested.second.ratio).toBe(0.9);
    const tiny = setRatio(abc, [], 0.1, 60);
    expect(tiny.type === "split" && tiny.ratio).toBe(0.5);
    expect(dividers(nested).map((divider) => [divider.path, divider.ratio])).toEqual([[[], 0.5], [["second"], 0.9]]);
    expect(equalize(nested)).toEqual(abc);
  });
});

describe("dropping a session on a pane's edge", () => {
  const vertical = (first: TerminalSplitNode, second: TerminalSplitNode): TerminalSplitNode => ({ type: "split", direction: "vertical", ratio: 0.5, first, second });
  const horizontal = (first: TerminalSplitNode, second: TerminalSplitNode): TerminalSplitNode => ({ type: "split", direction: "horizontal", ratio: 0.5, first, second });
  const sessions = ["a", "b", "c", "d", "x", "y"].map((id) => ({ id, hostId: "host-1" }));

  it("puts the new pane on the side dropped on, half and half", () => {
    expect(insertLeaf(leaf("a"), "a", "x", "left")).toEqual(vertical(leaf("x"), leaf("a")));
    expect(insertLeaf(leaf("a"), "a", "x", "right")).toEqual(vertical(leaf("a"), leaf("x")));
    expect(insertLeaf(leaf("a"), "a", "x", "up")).toEqual(horizontal(leaf("x"), leaf("a")));
    expect(insertLeaf(leaf("a"), "a", "x", "down")).toEqual(horizontal(leaf("a"), leaf("x")));
    // Inside a tree only the pane dropped on splits; the rest keeps its ratios.
    const tree = { ...abc, ratio: 0.3 } as TerminalSplitNode;
    expect(insertLeaf(tree, "c", "x", "left")).toEqual({ ...tree, second: horizontal(leaf("b"), vertical(leaf("x"), leaf("c"))) });
    expect(insertLeaf(tree, "missing", "x", "left")).toBe(tree);
  });

  it("takes the edge nearest the pointer, across the pane's own width and height", () => {
    const pane = { left: 0.5, top: 0, width: 0.5, height: 1 };
    expect(paneDropSide(pane, { x: 0.52, y: 0.5 })).toBe("left");
    expect(paneDropSide(pane, { x: 0.98, y: 0.5 })).toBe("right");
    expect(paneDropSide(pane, { x: 0.75, y: 0.1 })).toBe("up");
    expect(paneDropSide(pane, { x: 0.75, y: 0.9 })).toBe("down");
    // 10% of the width from the left, 15% of the height from the top: left is nearer.
    expect(paneDropSide(pane, { x: 0.55, y: 0.15 })).toBe("left");
    // The very middle ties every edge: up, as Orca's sort leaves it.
    expect(paneDropSide(pane, { x: 0.75, y: 0.5 })).toBe("up");
    expect(paneDropSide({ left: 0, top: 0, width: 0, height: 1 }, { x: 0, y: 0 })).toBe("right");
  });

  it("knows the drops that leave the tree as it is", () => {
    const pair = vertical(leaf("a"), leaf("b"));
    expect(isPaneDropNoOp(pair, "a", "a", "left")).toBe(true);
    expect(isPaneDropNoOp(pair, "b", "a", "right")).toBe(true);
    expect(isPaneDropNoOp(pair, "a", "b", "left")).toBe(true);
    expect(isPaneDropNoOp(pair, "b", "a", "left")).toBe(false);
    expect(isPaneDropNoOp(pair, "b", "a", "down")).toBe(false);
    // Not halves of one split: the drop moves the pane.
    expect(isPaneDropNoOp(abc, "a", "b", "left")).toBe(false);
    expect(isPaneDropNoOp(abc, "c", "b", "down")).toBe(true);
  });

  it("splits a tab that is not split yet, the dropped session focused", () => {
    expect(moveSessionToPane({}, { tabId: "a", paneId: "a", sessionId: "x", side: "right" }, sessions)).toEqual({
      a: { root: vertical(leaf("a"), leaf("x")), activeLeafId: "x" },
    });
    expect(moveSessionToPane({}, { tabId: "a", paneId: "a", sessionId: "x", side: "up" }, sessions)).toEqual({
      a: { root: horizontal(leaf("x"), leaf("a")), activeLeafId: "x" },
    });
  });

  it("splits the pane dropped on in a split tab, leaving the others and any expanded pane behind", () => {
    const layouts: Record<string, TerminalSplitLayout> = { a: { root: abc, activeLeafId: "a", expandedLeafId: "b" } };
    expect(moveSessionToPane(layouts, { tabId: "a", paneId: "b", sessionId: "x", side: "left" }, sessions)).toEqual({
      a: { root: insertLeaf(abc, "b", "x", "left"), activeLeafId: "x" },
    });
  });

  it("moves a pane of another tab's split, that split closing up as when the pane closes", () => {
    const layouts: Record<string, TerminalSplitLayout> = {
      a: { root: vertical(leaf("a"), leaf("b")), activeLeafId: "a" },
      c: { root: horizontal(leaf("c"), vertical(leaf("d"), leaf("x"))), activeLeafId: "x" },
    };
    expect(moveSessionToPane(layouts, { tabId: "a", paneId: "b", sessionId: "x", side: "down" }, sessions)).toEqual({
      a: { root: vertical(leaf("a"), horizontal(leaf("b"), leaf("x"))), activeLeafId: "x" },
      // x's place goes to d, which takes the focus.
      c: { root: horizontal(leaf("c"), leaf("d")), activeLeafId: "d" },
    });
    // A split left with one pane is a tab that is not split.
    const pair = { a: { root: vertical(leaf("a"), leaf("x")), activeLeafId: "x" } };
    expect(moveSessionToPane(pair, { tabId: "c", paneId: "c", sessionId: "x", side: "right" }, sessions)).toEqual({
      c: { root: vertical(leaf("c"), leaf("x")), activeLeafId: "x" },
    });
  });

  it("moves a pane within its own tab's split", () => {
    const layouts = { a: { root: abc, activeLeafId: "a" } };
    expect(moveSessionToPane(layouts, { tabId: "a", paneId: "a", sessionId: "c", side: "left" }, sessions)).toEqual({
      a: { root: vertical(vertical(leaf("c"), leaf("a")), leaf("b")), activeLeafId: "c" },
    });
    const pair = { a: { root: vertical(leaf("a"), leaf("b")), activeLeafId: "a" } };
    expect(moveSessionToPane(pair, { tabId: "a", paneId: "a", sessionId: "b", side: "left" }, sessions)).toEqual({
      a: { root: vertical(leaf("b"), leaf("a")), activeLeafId: "b" },
    });
  });

  it("moves a session heading a split alone, its tab going on as the pane taking the focus", () => {
    const layouts: Record<string, TerminalSplitLayout> = {
      a: { root: vertical(leaf("a"), leaf("b")), activeLeafId: "a" },
      c: { root: horizontal(leaf("c"), vertical(leaf("d"), leaf("x"))), activeLeafId: "c" },
    };
    const drop = { tabId: "a", paneId: "b", sessionId: "c", side: "right" as const };
    // d touches the edge c frees, so it takes the focus and goes on as the tab, with x.
    expect(moveSessionToPane(layouts, drop, sessions)).toEqual({
      a: { root: vertical(leaf("a"), vertical(leaf("b"), leaf("c"))), activeLeafId: "c" },
      d: { root: vertical(leaf("d"), leaf("x")), activeLeafId: "d" },
    });
    // That pane's session gone: the next one still here goes on as the tab.
    expect(moveSessionToPane(layouts, drop, sessions.filter((s) => s.id !== "d"))).toEqual({
      a: { root: vertical(leaf("a"), vertical(leaf("b"), leaf("c"))), activeLeafId: "c" },
      x: { root: vertical(leaf("d"), leaf("x")), activeLeafId: "x" },
    });
    // One pane left: that tab is not split any more.
    const pair = { ...layouts, c: { root: vertical(leaf("c"), leaf("d")), activeLeafId: "d" } };
    expect(moveSessionToPane(pair, drop, sessions)).toEqual({
      a: { root: vertical(leaf("a"), vertical(leaf("b"), leaf("c"))), activeLeafId: "c" },
    });
    // Its own panes cannot take it.
    expect(moveSessionToPane(layouts, { tabId: "d", paneId: "d", sessionId: "c", side: "right" }, sessions)).toBeUndefined();
  });

  it("refuses the drops that change nothing, another machine's session, and gone sessions", () => {
    const layouts: Record<string, TerminalSplitLayout> = {
      a: { root: vertical(leaf("a"), leaf("b")), activeLeafId: "a" },
      c: { root: vertical(leaf("c"), leaf("d")), activeLeafId: "c" },
    };
    const drop = (sessionId: string, paneId: string, side: "left" | "right" | "up" | "down" = "right", tabId = "a") =>
      moveSessionToPane(layouts, { tabId, paneId, sessionId, side }, sessions);
    // Its own pane, and the tab it heads.
    expect(drop("b", "b")).toBeUndefined();
    expect(drop("a", "b")).toBeUndefined();
    expect(drop("x", "x", "left", "x")).toBeUndefined();
    // Already there.
    expect(drop("b", "a", "right")).toBeUndefined();
    // Not a pane of this tab.
    expect(drop("x", "d")).toBeUndefined();
    // Another machine.
    expect(moveSessionToPane(layouts, { tabId: "a", paneId: "a", sessionId: "y", side: "right" }, [...sessions.filter((s) => s.id !== "y"), { id: "y", hostId: "host-2" }])).toBeUndefined();
    // Gone: the session, or the tab.
    expect(moveSessionToPane(layouts, { tabId: "a", paneId: "a", sessionId: "x", side: "right" }, sessions.filter((s) => s.id !== "x"))).toBeUndefined();
    expect(moveSessionToPane(layouts, { tabId: "a", paneId: "a", sessionId: "x", side: "right" }, sessions.filter((s) => s.id !== "a"))).toBeUndefined();
  });

  it("drops what a tab whose session is gone still claims of the session and the pane", () => {
    const layouts: Record<string, TerminalSplitLayout> = {
      gone: { root: vertical(leaf("gone"), leaf("x")), activeLeafId: "x" },
      lost: { root: vertical(leaf("lost"), leaf("a")), activeLeafId: "a" },
      kept: { root: vertical(leaf("kept"), leaf("c")), activeLeafId: "c" },
    };
    expect(moveSessionToPane(layouts, { tabId: "a", paneId: "a", sessionId: "x", side: "right" }, sessions)).toEqual({
      kept: layouts.kept,
      a: { root: vertical(leaf("a"), leaf("x")), activeLeafId: "x" },
    });
  });
});

describe("merging the layouts read from disk under those made meanwhile", () => {
  const pair = (first: string, second: string, active = first): TerminalSplitLayout => ({
    root: { type: "split", direction: "vertical", ratio: 0.5, first: leaf(first), second: leaf(second) }, activeLeafId: active,
  });
  const owners = (layouts: Record<string, TerminalSplitLayout>): string[] => Object.values(layouts).flatMap((layout) => leafIds(layout.root));

  it("keeps what was made meanwhile, and a read layout gives up the sessions it holds", () => {
    // b = [b, x] on disk; a = [a, x] made before it was read.
    expect(mergeLoadedLayouts({ b: pair("b", "x") }, { a: pair("a", "x", "x") })).toEqual({ a: pair("a", "x", "x") });
    // Only the sessions taken go; the rest of the read layout stays.
    const three: TerminalSplitLayout = { root: { type: "split", direction: "vertical", first: leaf("b"), second: { type: "split", direction: "horizontal", first: leaf("x"), second: leaf("y") } }, activeLeafId: "x" };
    expect(mergeLoadedLayouts({ b: three }, { a: pair("a", "x") })).toEqual({
      b: { root: { type: "split", direction: "vertical", first: leaf("b"), second: leaf("y") }, activeLeafId: "y" },
      a: pair("a", "x"),
    });
    // Read layouts that touch nothing made meanwhile, and a tab made meanwhile, stay as they are.
    expect(mergeLoadedLayouts({ b: pair("b", "y"), a: pair("a", "z") }, { a: pair("a", "x") })).toEqual({ b: pair("b", "y"), a: pair("a", "x") });
  });

  it("hands a read tab whose own session was taken to the pane taking the focus", () => {
    // b = [b, y, z] on disk; b became a pane of a meanwhile.
    const three: TerminalSplitLayout = { root: { type: "split", direction: "vertical", first: leaf("b"), second: { type: "split", direction: "horizontal", first: leaf("y"), second: leaf("z") } }, activeLeafId: "b" };
    const merged = mergeLoadedLayouts({ b: three }, { a: pair("a", "b") });
    expect(merged).toEqual({
      y: { root: { type: "split", direction: "horizontal", first: leaf("y"), second: leaf("z") }, activeLeafId: "y" },
      a: pair("a", "b"),
    });
  });

  it("never leaves a session in two layouts, even when the file holds it twice", () => {
    const merged = mergeLoadedLayouts({ b: pair("b", "x"), c: pair("c", "x"), d: pair("d", "e") }, { a: pair("a", "e") });
    expect(merged).toEqual({ b: pair("b", "x"), a: pair("a", "e") });
    const ids = owners(merged);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
