import { describe, expect, it } from "vitest";
import { addFloatingTab, closeFloatingTab, emptyFloatingWorkspace, moveFloatingTab, normalizeFloatingWorkspace, splitFloatingPane } from "./floating-workspace";

describe("floating workspace layout", () => {
  it("creates all tab kinds, splits, reorders, and collapses an empty split", () => {
    let state = emptyFloatingWorkspace();
    for (const kind of ["terminal", "browser", "markdown"] as const) state = addFloatingTab(state, { id: kind, kind, title: kind });
    state = splitFloatingPane(state, "terminal", "vertical", "right");
    expect(state.layout.type).toBe("split");
    expect(state.focusedPaneId).toBe("right");
    state = moveFloatingTab(state, "markdown", "right", 0);
    expect(state.tabs).toHaveLength(3);
    state = closeFloatingTab(state, "terminal");
    state = closeFloatingTab(state, "markdown");
    expect(state.layout.type).toBe("pane");
    expect(state.tabs.map((tab) => tab.id)).toEqual(["browser"]);
  });
  it("restores layout and discards malformed, duplicate and unsafe tabs", () => {
    const state = addFloatingTab(emptyFloatingWorkspace(), { id: "browser", kind: "browser", title: "Web", url: "https://example.test/" });
    expect(normalizeFloatingWorkspace(JSON.parse(JSON.stringify(state)))).toEqual(state);
    expect(normalizeFloatingWorkspace({ ...state, tabs: [...state.tabs, ...state.tabs, { id: "bad", kind: "browser", url: "file:///etc/passwd" }] }).tabs).toHaveLength(1);
    expect(normalizeFloatingWorkspace({ layout: { type: "split" }, tabs: null })).toEqual(emptyFloatingWorkspace());
  });
  it("can drag a tab into a new split beside a different pane", () => {
    let state = emptyFloatingWorkspace();
    for (const id of ["one", "two", "three"]) state = addFloatingTab(state, { id, kind: "terminal", title: id });
    state = splitFloatingPane(state, "one", "vertical", "right");
    state = splitFloatingPane(state, "two", "horizontal", "bottom", "right");
    expect(state.layout.type === "split" && state.layout.second.type).toBe("split");
    expect(state.layout.type === "split" && state.layout.first.type === "pane" && state.layout.first.tabs).toEqual(["three"]);
  });
  it("reorders the visible tab strip as well as its pane, and restores that order", () => {
    let state = emptyFloatingWorkspace();
    for (const id of ["one", "two", "three"]) state = addFloatingTab(state, { id, kind: "terminal", title: id });
    state = moveFloatingTab(state, "three", state.focusedPaneId, 0);
    expect(state.tabs.map((tab) => tab.id)).toEqual(["three", "one", "two"]);
    expect(normalizeFloatingWorkspace(JSON.parse(JSON.stringify(state))).tabs.map((tab) => tab.id)).toEqual(["three", "one", "two"]);
  });
});
