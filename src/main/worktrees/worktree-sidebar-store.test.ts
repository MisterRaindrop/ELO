import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mergeSidebarProjects, sanitizeWorktreeSidebarMetadata, WorktreeSidebarStore } from "./worktree-sidebar-store";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("WorktreeSidebarStore", () => {
  it("sanitizes metadata, breaks parent cycles, and strips invalid entries", () => {
    const clean = sanitizeWorktreeSidebarMetadata({
      pinnedWorktrees: [{ hostId: "h1", path: "/repo/wt/" }, { hostId: "h1", path: "/repo/wt" }, { hostId: "h1", path: "bad" }],
      sleepingWorktrees: ["h1\u0000/repo/wt\u0000worktree"],
      unreadWorktrees: ["h1\u0000/repo/wt\u0000worktree"],
      mutedWorktrees: ["h1\u0000/repo/wt\u0000worktree"],
      hiddenProjects: [{ hostId: "h1", path: "/old/repo" }],
      worktreeStatuses: { "h1\u0000/repo/wt\u0000worktree": "review", "h1\u0000/repo/none\u0000worktree": "none", bad: "invalid" },
      worktreeDetails: { "h1\u0000/repo/wt\u0000worktree": { title: " Auth refactor ", notes: "check PR\r\n" }, empty: { title: "   " } },
      worktreeParents: {
        a: "b",
        b: "a",
        self: "self",
      },
      worktreeGroups: { "h1\u0000/repo": "f-1" },
    });

    expect(clean).toEqual({
      pinnedWorktrees: [{ hostId: "h1", path: "/repo/wt" }],
      sleepingWorktrees: ["h1\u0000/repo/wt\u0000worktree"],
      unreadWorktrees: ["h1\u0000/repo/wt\u0000worktree"],
      mutedWorktrees: ["h1\u0000/repo/wt\u0000worktree"],
      hiddenProjects: [{ hostId: "h1", path: "/old/repo" }],
      worktreeStatuses: { "h1\u0000/repo/wt\u0000worktree": "review" },
      worktreeDetails: { "h1\u0000/repo/wt\u0000worktree": { title: "Auth refactor", notes: "check PR" } },
      worktreeParents: { a: "b" },
      worktreeGroups: { "h1\u0000/repo": "f-1" },
    });
  });

  it("persists metadata across store reloads and cleans removed hosts", async () => {
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "moshi-wt-meta-"));
    dirs.push(dataDirectory);
    const store = new WorktreeSidebarStore({ dataDirectory });
    await store.save({
      pinnedWorktrees: [{ hostId: "h1", path: "/a" }, { hostId: "h2", path: "/b" }],
      sleepingWorktrees: ["h1\u0000/a\u0000worktree", "h2\u0000/b\u0000worktree"],
      worktreeStatuses: { "h1\u0000/a\u0000worktree": "in_progress", "h2\u0000/b\u0000worktree": "done" },
    });
    const reloaded = new WorktreeSidebarStore({ dataDirectory });
    const merged = mergeSidebarProjects({ directories: [], expanded: [] }, await reloaded.get());
    expect(merged.pinnedWorktrees).toEqual([{ hostId: "h1", path: "/a" }, { hostId: "h2", path: "/b" }]);
    expect(merged.worktreeStatuses).toEqual({ "h1\u0000/a\u0000worktree": "in_progress", "h2\u0000/b\u0000worktree": "done" });

    await reloaded.removeHost("h1");
    await expect(new WorktreeSidebarStore({ dataDirectory }).get()).resolves.toEqual({
      pinnedWorktrees: [{ hostId: "h2", path: "/b" }],
      sleepingWorktrees: ["h2\u0000/b\u0000worktree"],
      worktreeStatuses: { "h2\u0000/b\u0000worktree": "done" },
    });
  });

  it("persists custom workspaceStatuses, manual orders, column width, sort mode, and filters", async () => {
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "moshi-wb-meta-"));
    dirs.push(dataDirectory);
    const store = new WorktreeSidebarStore({ dataDirectory });
    await store.save({
      workspaceStatuses: [
        { id: "todo", label: "Todo", color: "neutral", icon: "circle" },
        { id: "qa", label: "QA Verify", color: "violet", icon: "flag" },
      ],
      worktreeStatuses: {
        "h1\u0000/repo/wt\u0000worktree": "qa",
        "h2\u0000/repo/wt2\u0000worktree": "todo",
      },
      worktreeManualOrders: {
        "h1\u0000/repo/wt\u0000worktree": 5000,
        "h2\u0000/repo/wt2\u0000worktree": 4000,
      },
      workspaceBoardColumnWidth: 360,
      workspaceBoardSortBy: "manual",
      workspaceBoardFilters: {
        hideSleeping: true,
        showAllWorkspaces: true,
        repoKeys: ["h1\u0000/repo", "h2\u0000/repo"],
      },
      workspaceBoardKeys: [
        "h1\u0000/repo/wt\u0000worktree",
        "h2\u0000/repo/wt2\u0000worktree",
      ],
      workspaceBoardDisplay: {
        directoryPathDepth: 2,
        showHost: true,
        showSummary: true,
      },
      worktreeDetails: {
        "h1\u0000/repo/wt\u0000worktree": { initialSummary: "Initial board task summary" },
      },
    });
    const loaded = await new WorktreeSidebarStore({ dataDirectory }).get();
    expect(loaded.workspaceStatuses).toEqual([
      { id: "todo", label: "Todo", color: "neutral", icon: "circle" },
      { id: "qa", label: "QA Verify", color: "violet", icon: "flag" },
    ]);
    expect(loaded.worktreeStatuses).toEqual({
      "h1\u0000/repo/wt\u0000worktree": "qa",
      "h2\u0000/repo/wt2\u0000worktree": "todo",
    });
    expect(loaded.worktreeManualOrders).toEqual({
      "h1\u0000/repo/wt\u0000worktree": 5000,
      "h2\u0000/repo/wt2\u0000worktree": 4000,
    });
    expect(loaded.workspaceBoardColumnWidth).toBe(360);
    expect(loaded.workspaceBoardSortBy).toBe("manual");
    expect(loaded.workspaceBoardFilters).toEqual({
      hideSleeping: true,
      showAllWorkspaces: true,
      repoKeys: ["h1\u0000/repo", "h2\u0000/repo"],
    });
    expect(loaded.workspaceBoardKeys).toEqual([
      "h1\u0000/repo/wt\u0000worktree",
      "h2\u0000/repo/wt2\u0000worktree",
    ]);
    expect(loaded.workspaceBoardDisplay).toEqual({
      directoryPathDepth: 2,
      showHost: true,
      showSummary: true,
    });
    expect(loaded.worktreeDetails).toEqual({
      "h1\u0000/repo/wt\u0000worktree": { initialSummary: "Initial board task summary" },
    });

    await store.removeHost("h1");
    const afterRemove = await new WorktreeSidebarStore({ dataDirectory }).get();
    expect(afterRemove.worktreeManualOrders).toEqual({ "h2\u0000/repo/wt2\u0000worktree": 4000 });
    expect(afterRemove.workspaceBoardKeys).toEqual(["h2\u0000/repo/wt2\u0000worktree"]);
    expect(afterRemove.workspaceBoardDisplay).toEqual({ directoryPathDepth: 2, showHost: true, showSummary: true });
    expect(afterRemove.workspaceBoardFilters).toEqual({
      hideSleeping: true,
      showAllWorkspaces: true,
      repoKeys: ["h2\u0000/repo"],
    });
  });
});


it("preserves base sidebar orders when merging lifecycle metadata", () => {
  const base = { directories: [], expanded: [], directoryOrders: { h: ["/b", "/a"] }, sessionOrders: { "h\0/a": ["chat:c", "session:s"] } };
  expect(mergeSidebarProjects(base, { sleepingWorktrees: ["h\0/a\0worktree"] })).toEqual({ ...base, sleepingWorktrees: ["h\0/a\0worktree"] });
});

describe("sidebar view settings persistence", () => {
  it("sanitizes every view field and drops defaults, invalid values and oversized entries", () => {
    expect(sanitizeWorktreeSidebarMetadata({ sidebarViewSettings: { hostIds: ["h", "h", "bad\n", "x".repeat(201)], repoKeys: ["h\0/repo", "h\0/repo", "invalid", "h\0relative"], groupBy: "status", sortBy: "manual", directoryPathDepth: "auto", showHost: true, hideWorktrees: true, hideSleeping: true, hideDetachedHead: true, hideMainCheckout: true, hideHiddenWorktreesSection: true, hideInactiveDays: 7, hideEmptyWorktreesDays: 3, extra: true } }).sidebarViewSettings).toEqual({ hostIds: ["h"], repoKeys: ["h\0/repo"], groupBy: "status", sortBy: "manual", directoryPathDepth: "auto", showHost: true, hideWorktrees: true, hideSleeping: true, hideDetachedHead: true, hideMainCheckout: true, hideHiddenWorktreesSection: true, hideInactiveDays: 7, hideEmptyWorktreesDays: 3 });
    for (const value of [null, [], "invalid", { groupBy: "project", sortBy: "recent", directoryPathDepth: 1, hideInactiveDays: 5, hideEmptyWorktreesDays: 2, showHost: false, hideWorktrees: false, hideSleeping: "true", hideMainCheckout: false }, { groupBy: "invalid", sortBy: "invalid", directoryPathDepth: 4 }]) expect(sanitizeWorktreeSidebarMetadata({ sidebarViewSettings: value }).sidebarViewSettings).toBeUndefined();
  });
  it("round trips view settings independently of board filters, merges base state and prunes deleted hosts", async () => {
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "moshi-sidebar-view-"));
    dirs.push(dataDirectory);
    const store = new WorktreeSidebarStore({ dataDirectory });
    const sidebarViewSettings = { hostIds: ["h1", "h2"], repoKeys: ["h1\0/a", "h2\0/b"], groupBy: "none" as const, sortBy: "name" as const, directoryPathDepth: 3 as const, hideInactiveDays: 30 as const };
    await store.save({ sidebarViewSettings, workspaceBoardFilters: { hideSleeping: true } });
    const reloaded = new WorktreeSidebarStore({ dataDirectory });
    const base = { directories: [{ hostId: "h1", path: "/a" }], expanded: ["host:h1"] };
    expect(mergeSidebarProjects(base, await reloaded.get())).toEqual({ ...base, sidebarViewSettings, workspaceBoardFilters: { hideSleeping: true } });
    await reloaded.removeHost("h1");
    expect((await new WorktreeSidebarStore({ dataDirectory }).get()).sidebarViewSettings).toEqual({ ...sidebarViewSettings, hostIds: ["h2"], repoKeys: ["h2\0/b"] });
    await reloaded.save({ sidebarViewSettings: {} });
    expect((await new WorktreeSidebarStore({ dataDirectory }).get()).sidebarViewSettings).toBeUndefined();
  });
});
