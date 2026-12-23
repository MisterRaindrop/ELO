import { describe, expect, it } from "vitest";

import {
  addWorkbenchItemToStack,
  closeWorkbenchStackItem,
  closeWorkbenchEntry,
  createDefaultWorkbench,
  ensureSessionTerminal,
  moveEntryToPane,
  openWorkbenchItem,
  removeWorkbenchItems,
  stackWorkbenchItems,
  toggleWorkbenchSplit,
} from "./workbench-state";

describe("workbench state", () => {
  it("changes only the terminal item when switching Session on one Host", () => {
    const initial = openWorkbenchItem(createDefaultWorkbench("host-1"), {
      id: "file:readme",
      kind: "file",
      title: "README.md",
      path: "/srv/project/README.md",
    });
    const first = ensureSessionTerminal(initial, "session-1", "moshi-1", "/srv/project");
    const second = ensureSessionTerminal(first, "session-2", "moshi-2");

    expect(second.items.find((item) => item.kind === "terminal")).toMatchObject({
      id: "terminal:host-1",
      sessionId: "session-2",
      title: "moshi-2",
    });
    expect(second.items.find((item) => item.id === "file:readme")).toEqual(
      initial.items.find((item) => item.id === "file:readme"),
    );
    expect(second.panes).toHaveLength(1);
    expect(second.toolSidebar.explorerPath).toBe("/srv/project");
  });

  it("opens at most two panes and merges them without dropping entries", () => {
    let state = toggleWorkbenchSplit(createDefaultWorkbench("host-1"));
    state = openWorkbenchItem(state, { id: "a", kind: "file", title: "a.cpp" }, "primary");
    state = openWorkbenchItem(state, { id: "b", kind: "file", title: "b.md" }, "secondary");

    const merged = toggleWorkbenchSplit(state);

    expect(merged.layout.kind).toBe("single");
    expect(merged.panes).toHaveLength(1);
    expect(merged.panes[0].entries.map((entry) => entry.id)).toEqual(["a", "b"]);
  });

  it("moves a terminal back to its remembered pane", () => {
    let state = ensureSessionTerminal(createDefaultWorkbench("host-1"), "session-1", "shell");
    state = toggleWorkbenchSplit(state);
    state = moveEntryToPane(state, "terminal:host-1", "secondary");

    expect(state.terminalPaneId).toBe("secondary");
    expect(state.panes[1].activeEntryId).toBe("terminal:host-1");
  });

  it("stacks document tabs but refuses to stack a terminal", () => {
    let state = ensureSessionTerminal(createDefaultWorkbench("host-1"), "session-1", "shell");
    state = openWorkbenchItem(state, { id: "a", kind: "file", title: "a.cpp" });
    state = openWorkbenchItem(state, { id: "b", kind: "file", title: "b.md" });
    const stacked = stackWorkbenchItems(state, "b", "a");

    expect(stacked.tabStacks[0]).toMatchObject({ itemIds: ["a", "b"], activeItemId: "a" });
    expect(stacked.panes[0].entries.map((entry) => entry.kind)).toEqual(["item", "stack"]);
    expect(stackWorkbenchItems(stacked, "a", "terminal:host-1")).toBe(stacked);
  });

  it("closes a stack and all of its member items", () => {
    let state = createDefaultWorkbench("host-1");
    state = openWorkbenchItem(state, { id: "a", kind: "file", title: "a.cpp" });
    state = openWorkbenchItem(state, { id: "b", kind: "file", title: "b.md" });
    state = stackWorkbenchItems(state, "b", "a");

    const closed = closeWorkbenchEntry(state, "primary", state.tabStacks[0].id);

    expect(closed.items).toEqual([]);
    expect(closed.tabStacks).toEqual([]);
    expect(closed.panes[0].entries).toEqual([]);
  });

  it("adds a third tab to a stack and unwraps the final member", () => {
    let state = createDefaultWorkbench("host-1");
    state = openWorkbenchItem(state, { id: "a", kind: "file", title: "a.cpp" });
    state = openWorkbenchItem(state, { id: "b", kind: "file", title: "b.md" });
    state = openWorkbenchItem(state, { id: "c", kind: "file", title: "c.sql" });
    state = stackWorkbenchItems(state, "b", "a");
    state = addWorkbenchItemToStack(state, "c", state.tabStacks[0].id);
    expect(state.tabStacks[0].itemIds).toEqual(["a", "b", "c"]);

    state = closeWorkbenchStackItem(state, state.tabStacks[0].id, "b");
    state = closeWorkbenchStackItem(state, state.tabStacks[0].id, "c");
    expect(state.tabStacks).toEqual([]);
    expect(state.panes[0].entries).toEqual([{ kind: "item", id: "a" }]);
  });

  it("removes matching legacy items and unwraps the remaining stack member", () => {
    let state = createDefaultWorkbench("host-1");
    state = openWorkbenchItem(state, {
      id: "legacy-commit",
      kind: "git-commit",
      title: "old commit",
      repositoryPath: "/srv/project",
    });
    state = openWorkbenchItem(state, { id: "readme", kind: "file", title: "README.md" });
    state = stackWorkbenchItems(state, "readme", "legacy-commit");

    const next = removeWorkbenchItems(state, (item) => item.kind === "git-commit");

    expect(next.items.map((item) => item.id)).toEqual(["readme"]);
    expect(next.tabStacks).toEqual([]);
    expect(next.panes[0]).toMatchObject({
      entries: [{ kind: "item", id: "readme" }],
      activeEntryId: "readme",
    });
  });
});
