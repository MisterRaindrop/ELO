import { describe, expect, it } from "vitest";
import type { SessionRecord } from "../../../shared/contracts";
import { DEFAULT_WORKSPACE_STATUSES, getDefaultWorkspaceStatusId } from "../../../shared/worktrees";
import type { SidebarFolderView, SidebarDirectoryView } from "./folders";
import { applySidebarViewSettings, groupSidebarView, hasActiveSidebarViewSettings, isSidebarInactive, isStaleEmptyWorktree, latestSidebarActivity, sortSidebarItems } from "./sidebar-view";
import { worktreeKey, type SidebarWorktreeView } from "./worktree-groups";

const now = Date.parse("2026-11-30T00:00:00Z");
const session = (id: string, extra: Partial<SessionRecord> = {}): SessionRecord => ({ id, remoteSessionId: id, hostId: "h", provider: "tmux", runtimeState: "idle", lastActivityAt: new Date(now - 10 * 86_400_000).toISOString(), ...extra });
const tree = (name: string, extra: Partial<SidebarWorktreeView> = {}): SidebarWorktreeView => ({ key: worktreeKey("h", `/wt/${name}`), hostId: "h", repo: "/repo", entry: { path: `/wt/${name}`, branch: name, main: false, bare: false, locked: false, prunable: false, moshi: true }, shownByUser: true, sessions: [session(name)], chats: [], ...extra });
const directory = (path: string, extra: Partial<SidebarDirectoryView> = {}): SidebarDirectoryView => ({ key: `h\0${path}`, hostId: "h", path, pinned: false, sessions: [session(path)], chats: [], ...extra });
const folder = (directories: SidebarDirectoryView[], id = "h"): SidebarFolderView => ({ key: `host:${id}`, id, name: id, kind: "host", directories, sessions: directories.flatMap((dir) => dir.sessions), chats: [] });
const repo = (trees: SidebarWorktreeView[]): SidebarDirectoryView => directory("/repo", { worktrees: { path: "/repo", worktrees: trees, hidden: [] } });

describe("sidebar view", () => {
  it("recognizes only non-default settings", () => {
    expect(hasActiveSidebarViewSettings({ groupBy: "project", sortBy: "recent", directoryPathDepth: 1, showHost: false, hideWorktrees: false, hideMainCheckout: false, hostIds: [] })).toBe(false);
    for (const settings of [{ sortBy: "manual" as const }, { sortBy: "name" as const }, { showHost: true }, { hideWorktrees: true }, { hideMainCheckout: true }, { hideInactiveDays: 7 as const }, { hideEmptyWorktreesDays: 3 as const }, { directoryPathDepth: "auto" as const }, { repoKeys: ["h\0/repo"] }, { groupBy: "none" as const }]) expect(hasActiveSidebarViewSettings(settings)).toBe(true);
  });

  it("filters hosts and repositories without mutating source or losing filed items in scope", () => {
    const folders = [folder([directory("/repo"), directory("/else")]), folder([], "other"), { ...folder([]), kind: "user" as const, id: "user", key: "folder:user", sessions: [session("filed", { cwd: "/repo/src" }), session("out", { cwd: "/else" })] }];
    const result = applySidebarViewSettings(folders, { hostIds: ["h"], repoKeys: ["h\0/repo"] });
    expect(result.map((item) => item.id)).toEqual(["h", "user"]);
    expect(result[0].directories.map((dir) => dir.path)).toEqual(["/repo"]);
    expect(result[1].sessions.map((item) => item.id)).toEqual(["filed"]);
    expect(folders[0].directories).toHaveLength(2);
  });

  it("uses live and discovered working directories for filed sessions and keeps their split panes", () => {
    const filed = {
      ...folder([]), kind: "user" as const,
      sessions: [session("shell", { cwd: "/previous" }), session("pane", { cwd: "/else" }), session("found"), session("other", { cwd: "/repo2" })],
    };
    const result = applySidebarViewSettings([folder([directory("/repo")]), filed], { repoKeys: ["h\0/repo"] }, new Set(), now,
      { notes: { shell: { cwd: "/repo/sub/" } }, found: { found: "/repo" } }, { pane: "shell" });
    expect(result[1].sessions.map((item) => item.id)).toEqual(["shell", "pane", "found"]);
  });

  it("filters sleeping and detached linked worktrees while retaining the main checkout's sessions", () => {
    const normal = tree("normal");
    const main = tree("main", { entry: { ...normal.entry, path: "/repo", main: true, branch: undefined } });
    const result = applySidebarViewSettings([folder([repo([main, tree("sleep", { sleeping: true }), tree("detached", { entry: { ...normal.entry, branch: undefined } }), normal])])], { hideSleeping: true, hideDetachedHead: true, hideMainCheckout: true });
    expect(result[0].directories[0].worktrees?.worktrees.map((item) => item.key)).toEqual([main.key, normal.key]);
    expect(result[0].sessions.map((item) => item.id)).toEqual(["main", "normal"]);
  });

  it("applies inactivity cutoff only to known, old, unpinned and inactive items", () => {
    const old = tree("old");
    expect(isSidebarInactive(old, 7, now, new Set())).toBe(true);
    expect(isSidebarInactive(old, 14, now, new Set())).toBe(false);
    for (const item of [tree("pin", { pinned: true }), tree("unknown", { sessions: [session("x", { lastActivityAt: undefined })] }), tree("work", { sessions: [session("x", { runtimeState: "working" })] }), tree("wait", { sessions: [session("x", { runtimeState: "waiting" })] }), tree("unread", { manualUnread: true })]) expect(isSidebarInactive(item, 3, now, new Set())).toBe(false);
    expect(isSidebarInactive(old, 3, now, new Set(["old"]))).toBe(false);
    const source = [folder([repo([old, tree("pin", { pinned: true }), tree("sleep", { pinned: true, sleeping: true })]), directory("/old"), directory("/pinned", { pinned: true })])];
    const result = applySidebarViewSettings(source, { hideInactiveDays: 7, hideSleeping: true }, new Set(), now);
    expect(result[0].directories.map((dir) => dir.path)).toEqual(["/repo", "/pinned"]);
    expect(result[0].directories[0].worktrees?.worktrees.map((item) => item.entry.branch)).toEqual(["pin"]);
  });

  it("includes chat update/create timestamps and protects active chats", () => {
    const chats = [{ id: "c", title: "chat", agent: "codex", hostId: "h", cwd: "/repo", status: "working", createdAt: new Date(now - 20 * 86_400_000).toISOString(), updatedAt: new Date(now - 5 * 86_400_000).toISOString() } as const];
    const item = tree("chat", { sessions: [], chats: [...chats] });
    expect(latestSidebarActivity(item)).toBe(now - 5 * 86_400_000);
    expect(isSidebarInactive(item, 3, now, new Set())).toBe(false);
    const withStateSince = tree("prog", {
      sessions: [session("p", {
        lastActivityAt: new Date(now - 10 * 86_400_000).toISOString(),
        programStatus: { app: "codex", state: "working", seq: 1, active: true, observedAt: now, stateSince: now - 60_000 },
      })],
    });
    expect(latestSidebarActivity(withStateSince)).toBe(now - 60_000);
  });

  it("defaults omitted sortBy to recent when grouping by status or none", () => {
    const older = directory("/older", { sessions: [session("old", { lastActivityAt: new Date(now - 3_600_000).toISOString() })] });
    const newer = directory("/newer", { sessions: [session("new", { lastActivityAt: new Date(now - 60_000).toISOString() })] });
    const grouped = groupSidebarView([folder([older, newer])], { groupBy: "status" }, { directories: [], expanded: [] }, new Set());
    expect(grouped[0].entries.map((entry) => entry.directory.path)).toEqual(["/newer", "/older"]);
    const flat = groupSidebarView([folder([older, newer])], { groupBy: "none" }, { directories: [], expanded: [] }, new Set());
    expect(flat[0].entries.map((entry) => entry.directory.path)).toEqual(["/newer", "/older"]);
  });

  it("retains and prioritizes active children under idle parents", () => {
    const nested = (state: "working" | "waiting") => tree(state, { sessions: [session(state, {
      subagents: [{ id: "child", source: "hook-nested", state, updatedAtMs: now }],
    })] });
    const items = [tree("old"), nested("working"), nested("waiting")];
    const result = applySidebarViewSettings([folder([repo(items)])], { hideInactiveDays: 3, sortBy: "recent" }, new Set(), now);
    expect(result[0].directories[0].worktrees?.worktrees.map((item) => item.entry.branch)).toEqual(["waiting", "working"]);
  });

  it("preserves manual order and sorts by pinned, urgent activity, recency or name", () => {
    const items = [tree("z"), tree("a", { sessions: [session("a", { lastActivityAt: new Date(now).toISOString() })] }), tree("waiting", { sessions: [session("waiting", { runtimeState: "waiting" })] }), tree("pin", { pinned: true })];
    const names = (sortBy: "manual" | "name" | "recent") => sortSidebarItems(items, { sortBy }, (item) => item.entry.branch!, new Set()).map((item) => item.entry.branch);
    expect(names("manual")).toEqual(["z", "a", "waiting", "pin"]);
    expect(names("name")).toEqual(["pin", "a", "waiting", "z"]);
    expect(names("recent")).toEqual(["pin", "waiting", "a", "z"]);
  });

  it("groups individual worktrees and plain directories by resolved custom or legacy status", () => {
    const folders = [folder([repo([tree("todo", { workflowStatus: "todo" }), tree("progress", { workflowStatus: "in_progress" })]), directory("/plain")])];
    const projects = { directories: [], expanded: [], worktreeStatuses: { "h\0/plain": "todo" } };
    expect(groupSidebarView(folders, { groupBy: "project" }, projects, new Set())).toEqual([]);
    expect(groupSidebarView(folders, { groupBy: "none" }, projects, new Set())[0].entries).toHaveLength(3);
    const groups = groupSidebarView(folders, { groupBy: "status" }, projects, new Set());
    expect(groups.map((group) => [group.key, group.entries.length])).toEqual([["todo", 2], ["in-progress", 1]]);
  });

  it("uses the board status for a single checkout without nested worktree rows", () => {
    const projects = {
      directories: [], expanded: [],
      worktreeStatuses: { "h\0/repo": "todo", [worktreeKey("h", "/repo")]: "review" },
    };
    const groups = groupSidebarView([folder([directory("/repo")])], { groupBy: "status" }, projects, new Set());
    expect(groups.map((group) => group.key)).toEqual(["in-review"]);
  });

  it("does not assign the main checkout's status to a linked worktree", () => {
    const main = tree("main", { workflowStatus: "review" });
    main.entry = { ...main.entry, main: true, path: "/repo" };
    const topic = tree("topic");
    const groups = groupSidebarView([folder([repo([main, topic])])], { groupBy: "status" }, { directories: [], expanded: [] }, new Set());
    const byStatus = new Map(groups.map((group) => [group.key, group.entries.map((entry) => entry.key)]));
    expect(byStatus.get(getDefaultWorkspaceStatusId(DEFAULT_WORKSPACE_STATUSES))).toEqual([topic.key]);
    expect(byStatus.get("in-review")).toEqual([main.key]);
  });
  it("keeps the folded main checkout in its assigned status and preserves its chats", () => {
    const main = tree("main", { workflowStatus: "review" });
    main.entry = { ...main.entry, main: true, path: "/repo" };
    const groups = groupSidebarView([folder([repo([main, tree("topic")])])], { groupBy: "status", hideMainCheckout: true }, { directories: [], expanded: [] }, new Set());
    const entry = groups.find((group) => group.key === "in-review")!.entries[0];
    expect(entry.key).toBe("h\0/repo");
    expect(entry.worktree).toBeUndefined();
    expect(entry.directory.sessions).toEqual(main.sessions);
    expect(entry.directory.worktrees?.worktrees).toEqual([main]);
  });

  it("omits an empty main checkout in status and flat groups when hideMainCheckout is enabled", () => {
    const emptyMain = tree("main", { sessions: [], chats: [], workflowStatus: "review" });
    emptyMain.entry = { ...emptyMain.entry, main: true, path: "/repo" };
    const topic = tree("topic", { workflowStatus: "in_progress" });
    const statusGroups = groupSidebarView([folder([repo([emptyMain, topic])])], { groupBy: "status", hideMainCheckout: true }, { directories: [], expanded: [] }, new Set());
    expect(statusGroups.map((group) => group.key)).toEqual(["in-progress"]);
    const flatGroups = groupSidebarView([folder([repo([emptyMain, topic])])], { groupBy: "none", hideMainCheckout: true }, { directories: [], expanded: [] }, new Set());
    expect(flatGroups[0].entries.map((entry) => entry.key)).toEqual([topic.key]);
  });

  it("keeps main checkout first when sorting repository worktrees by name", () => {
    const main = tree("main");
    main.entry = { ...main.entry, main: true, path: "/repo" };
    const alpha = tree("alpha");
    const zeta = tree("zeta");
    const result = applySidebarViewSettings([folder([repo([main, zeta, alpha])])], { sortBy: "name" });
    expect(result[0].directories[0].worktrees?.worktrees.map((item) => item.entry.branch)).toEqual(["main", "alpha", "zeta"]);
  });

  it("folds only stale empty linked worktrees past hideEmptyWorktreesDays while keeping fresh, occupied, pinned, unread, and main worktrees", () => {
    const day = 86_400_000;
    const emptyTree = (name: string, ageDays: number | undefined, extra: Partial<SidebarWorktreeView> = {}) => tree(name, {
      sessions: [],
      chats: [],
      entry: {
        path: `/wt/${name}`,
        branch: name,
        main: false,
        bare: false,
        locked: false,
        prunable: false,
        moshi: true,
        ...(ageDays !== undefined ? { activityAt: now - ageDays * day } : {}),
      },
      ...extra,
    });
    const main = emptyTree("main", 30);
    main.entry = { ...main.entry, main: true, path: "/repo" };
    const staleEmpty = emptyTree("stale-empty", 10);
    const freshEmpty = emptyTree("fresh-empty", 1);
    const unknownAgeEmpty = emptyTree("unknown-empty", undefined);
    const pinnedEmpty = emptyTree("pinned-empty", 20, { pinned: true });
    const unreadEmpty = emptyTree("unread-empty", 20, { manualUnread: true });
    const withOldSession = tree("with-session", {
      entry: { path: "/wt/with-session", branch: "with-session", main: false, bare: false, locked: false, prunable: false, moshi: true, activityAt: now - 20 * day },
    });

    expect(isStaleEmptyWorktree(staleEmpty, 7, now)).toBe(true);
    expect(isStaleEmptyWorktree(staleEmpty, 14, now)).toBe(false);
    expect(isStaleEmptyWorktree(freshEmpty, 3, now)).toBe(false);
    expect(isStaleEmptyWorktree(unknownAgeEmpty, 3, now)).toBe(false);
    expect(isStaleEmptyWorktree(main, 3, now)).toBe(false);
    expect(isStaleEmptyWorktree(pinnedEmpty, 3, now)).toBe(false);
    expect(isStaleEmptyWorktree(unreadEmpty, 3, now)).toBe(false);
    expect(isStaleEmptyWorktree(withOldSession, 3, now)).toBe(false);

    const result = applySidebarViewSettings(
      [folder([repo([main, staleEmpty, freshEmpty, unknownAgeEmpty, pinnedEmpty, unreadEmpty, withOldSession])])],
      { hideEmptyWorktreesDays: 7 },
      new Set(),
      now,
    );
    const worktrees = result[0].directories[0].worktrees!;
    expect(worktrees.worktrees.map((item) => item.entry.branch)).toEqual([
      "main",
      "fresh-empty",
      "unknown-empty",
      "pinned-empty",
      "unread-empty",
      "with-session",
    ]);
    expect(worktrees.foldedEmpty?.map((item) => item.entry.branch)).toEqual(["stale-empty"]);
    // Also uses entry.activityAt for hideInactiveDays on empty worktrees.
    expect(isSidebarInactive(staleEmpty, 7, now, new Set())).toBe(true);
    expect(isSidebarInactive(freshEmpty, 7, now, new Set())).toBe(false);
  });

});
