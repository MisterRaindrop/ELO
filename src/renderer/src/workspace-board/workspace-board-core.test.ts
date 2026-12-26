import { describe, expect, it } from "vitest";
import type { HostSnapshot, SessionRecord, SidebarProjectsState } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import {
  DEFAULT_WORKSPACE_STATUSES,
  MAX_WORKSPACE_STATUSES,
  makeWorkspaceStatusId,
  normalizeWorkspaceStatuses,
  resolveWorkspaceStatusId,
  type WorktreeEntry,
  type WorktreeOverview,
} from "../../../shared/worktrees";
import { projectKey } from "../session/projects";
import {
  cleanDeletedWorktreeState,
  hideProject,
  removeHostFromSidebarProjects,
  removeWorkspaceStatus,
  worktreeKey,
} from "../session/worktree-groups";
import { buildWorkspaceBoardIndex, buildWorkspaceBoardProjection, createBoardItemOrderer, filterWorkspaceBoardProjection } from "./board-projection";
import { resolveFullLaneDropIndex } from "./filtered-drop-index";
import {
  buildManualOrderUpdatesForGroupDrop,
  moveWorktreeIdsWithinGroup,
  shouldWriteManualOrderForGroupDrop,
} from "./manual-order";
import {
  getSelectionIntent,
  pruneSelection,
  updateAreaSelection,
  updateSelection,
} from "./multi-selection";

const REPO = "/Users/me/app";
const WT_A = "/Users/me/.moshi/worktrees/app-a";
const WT_B = "/Users/me/.moshi/worktrees/app-b";

const makeSession = (id: string, cwd: string, extra: Partial<SessionRecord> = {}): SessionRecord => ({
  id,
  provider: "tmux",
  hostId: "local",
  remoteSessionId: id,
  tmuxPane: id,
  displayName: id,
  runtimeState: "idle",
  cwd,
  lastActivityAt: "2026-11-26T10:00:00.000Z",
  ...extra,
});

const makeEntry = (path: string, extra: Partial<WorktreeEntry> = {}): WorktreeEntry => ({
  path,
  main: false,
  bare: false,
  locked: false,
  prunable: false,
  moshi: path.includes("/.moshi/"),
  ...extra,
});

const hostSnapshot = (sessions: SessionRecord[]): HostSnapshot => ({
  host: {
    id: "local",
    displayName: "This Mac",
    address: "localhost",
    sshPort: 22,
    username: "me",
    authKind: "ssh-agent",
    preferredTransport: "ssh",
    createdAt: "",
    updatedAt: "",
  },
  runtimeState: "online",
  sessions,
});

const makeOverview = (worktrees: WorktreeEntry[]): WorktreeOverview => ({
  hostId: "local",
  directories: Object.fromEntries(worktrees.map(({ path }) => [path, { repo: REPO, worktree: path, top: true }])),
  repos: [{ path: REPO, worktrees }],
  checkedAt: 1,
});

const projectBoard = (overrides: Partial<Parameters<typeof buildWorkspaceBoardProjection>[0]>) =>
  buildWorkspaceBoardProjection({
    hosts: [hostSnapshot([])],
    localHostIds: new Set(["local"]),
    projects: { directories: [], expanded: [] },
    chats: [],
    overviews: {},
    paneParents: {},
    where: {},
    connectedSessionIds: new Set(),
    unreadCompletedSessionIds: new Set(),
    query: "",
    ...overrides,
  });

describe("workspace board core logic", () => {
  it("reuses lane order for search and keeps incremental ordering identical to a fresh projection", () => {
    const sessions = [makeSession("one", REPO), makeSession("two", WT_A), makeSession("three", WT_B)];
    const inputs = {
      hosts: [hostSnapshot(sessions)], localHostIds: new Set(["local"]), projects: { directories: [], expanded: [] },
      chats: [], overviews: {}, paneParents: {}, where: {}, connectedSessionIds: new Set<string>(),
      unreadCompletedSessionIds: new Set<string>(), filters: { showAllWorkspaces: true }, sortBy: "manual" as const,
    };
    const order = createBoardItemOrderer();
    const index = buildWorkspaceBoardIndex(inputs, order);
    const matches = filterWorkspaceBoardProjection(index, "two");
    expect(matches.renderedItems.map((item) => item.path)).toEqual([WT_A]);
    expect(matches.unfilteredLaneIds).toBe(index.unfilteredLaneIds);
    expect(matches.itemByKey).toBe(index.itemByKey);
    const key = worktreeKey("local", WT_B);
    for (const projects of [
      { ...inputs.projects, worktreeManualOrders: { [key]: 5 } },
      { ...inputs.projects, worktreeStatuses: { [key]: "done" } },
      inputs.projects,
    ]) {
      const params = { ...inputs, projects };
      expect(buildWorkspaceBoardIndex(params, order).boardDragGroups)
        .toEqual(buildWorkspaceBoardProjection({ ...params, query: "" }).boardDragGroups);
    }
  });

  it("maps legacy MoshiHub statuses onto Orca default statuses and falls back to in-progress", () => {
    expect(resolveWorkspaceStatusId(undefined, DEFAULT_WORKSPACE_STATUSES)).toBe("in-progress");
    expect(resolveWorkspaceStatusId("none", DEFAULT_WORKSPACE_STATUSES)).toBe("in-progress");
    expect(resolveWorkspaceStatusId("in_progress", DEFAULT_WORKSPACE_STATUSES)).toBe("in-progress");
    expect(resolveWorkspaceStatusId("review", DEFAULT_WORKSPACE_STATUSES)).toBe("in-review");
    expect(resolveWorkspaceStatusId("done", DEFAULT_WORKSPACE_STATUSES)).toBe("completed");
    expect(resolveWorkspaceStatusId("follow_up", DEFAULT_WORKSPACE_STATUSES)).toBe("todo");
    expect(resolveWorkspaceStatusId("todo", DEFAULT_WORKSPACE_STATUSES)).toBe("todo");
  });

  it("reorders items within and across groups with sparse manual order updates", () => {
    expect(moveWorktreeIdsWithinGroup(["a", "b", "c", "d"], ["c"], 1)).toEqual(["a", "c", "b", "d"]);
    expect(moveWorktreeIdsWithinGroup(["a", "b", "c", "d"], ["a", "b"], 4)).toEqual(["c", "d", "a", "b"]);

    const groups = [
      { key: "todo", worktreeIds: ["a", "b"] },
      { key: "in-progress", worktreeIds: ["c", "d"] },
    ];
    const result = buildManualOrderUpdatesForGroupDrop({
      groups,
      targetGroupKey: "in-progress",
      draggedIds: ["a"],
      dropIndex: 1,
      now: 10_000,
      rankByWorktreeId: new Map([["a", 4000], ["b", 3000], ["c", 2000], ["d", 1000]]),
      allWorktreeIds: ["a", "b", "c", "d"],
    });
    expect(result.changed).toBe(true);
    expect(result.orderedIds).toEqual(["b", "c", "a", "d"]);
    expect(result.updates.get("a")?.manualOrder).toBe(1500);
    expect(result.updates.size).toBe(1);

    expect(shouldWriteManualOrderForGroupDrop({ sortBy: "recent", sourceGroupKeys: ["todo"], targetGroupKey: "todo" })).toBe(true);
    expect(shouldWriteManualOrderForGroupDrop({ sortBy: "recent", sourceGroupKeys: ["todo"], targetGroupKey: "in-progress" })).toBe(false);
    expect(shouldWriteManualOrderForGroupDrop({ sortBy: "manual", sourceGroupKeys: ["todo"], targetGroupKey: "in-progress" })).toBe(true);
  });

  it("resolves filtered drop indexes back to full lane positions", () => {
    const full = ["a", "b", "c", "d", "e"];
    const rendered = ["b", "d"];
    expect(resolveFullLaneDropIndex({ fullLaneIds: full, renderedIds: rendered, filteredDropIndex: 0 })).toBe(1);
    expect(resolveFullLaneDropIndex({ fullLaneIds: full, renderedIds: rendered, filteredDropIndex: 1 })).toBe(3);
    expect(resolveFullLaneDropIndex({ fullLaneIds: full, renderedIds: rendered, filteredDropIndex: 2 })).toBe(4);
    expect(resolveFullLaneDropIndex({ fullLaneIds: full, renderedIds: [], filteredDropIndex: 0 })).toBe(5);
  });

  it("handles replace, toggle, range, area, and pruned multi-selection", () => {
    const visible = ["a", "b", "c", "d"];
    expect(getSelectionIntent({ metaKey: true, ctrlKey: false, shiftKey: false }, true)).toBe("toggle");
    expect(getSelectionIntent({ metaKey: false, ctrlKey: false, shiftKey: true }, true)).toBe("range");

    const toggled = updateSelection({
      visibleIds: visible,
      previousSelectedIds: new Set(["a"]),
      previousAnchorId: "a",
      targetId: "c",
      intent: "toggle",
    });
    expect([...toggled.selectedIds]).toEqual(["a", "c"]);

    const ranged = updateSelection({
      visibleIds: visible,
      previousSelectedIds: new Set(["a"]),
      previousAnchorId: "a",
      targetId: "c",
      intent: "range",
    });
    expect([...ranged.selectedIds]).toEqual(["a", "b", "c"]);

    const area = updateAreaSelection({
      visibleIds: visible,
      previousSelectedIds: new Set(["a"]),
      previousAnchorId: "a",
      areaIds: ["d", "b"],
      additive: true,
    });
    expect([...area.selectedIds]).toEqual(["a", "b", "d"]);

    const pruned = pruneSelection(new Set(["a", "gone"]), "gone", visible);
    expect([...pruned.selectedIds]).toEqual(["a"]);
    expect(pruned.anchorId).toBe("a");
  });

  it("starts with empty lanes and still resolves unboarded sidebar worktrees for drag-in", () => {
    const key = worktreeKey("local", WT_A);
    const projection = projectBoard({
      hosts: [hostSnapshot([makeSession("s1", WT_A)])],
      overviews: { local: makeOverview([makeEntry(REPO, { main: true }), makeEntry(WT_A)]) },
      projects: { directories: [], expanded: [], workspaceBoardKeys: [] },
    });

    const card = projection.itemByKey.get(key);
    expect(card).toMatchObject({ key, inBoard: false, isWorktree: true });
    expect(projection.allItems).toContain(card);
    expect(projection.emptyBoardCandidateKeys).toContain(key);
    expect(projection.filteredItems).toEqual([]);
    expect(projection.availableRepos).toEqual([]);
    expect(projection.totalCount).toBe(0);
    expect([...projection.laneViews.values()].every((lane) => lane.totalCount === 0 && lane.items.length === 0)).toBe(true);
    expect(projection.unfilteredLaneIds.get("in-progress")).toEqual([]);
    expect(projection.unfilteredDragGroups.flatMap((group) => group.worktreeIds)).toEqual([]);
    expect(projection.unfilteredOrderedIds).toEqual([]);
  });

  it("only offers eligible keys for an empty board, never when filters hide an existing member", () => {
    const main = worktreeKey("local", REPO);
    const feature = worktreeKey("local", WT_A);
    const params = {
      hosts: [hostSnapshot([makeSession("s1", WT_A)])],
      overviews: { local: makeOverview([makeEntry(REPO, { main: true }), makeEntry(WT_A, { branch: "feature" })]) },
      filters: { hideMainCheckout: true },
    };
    const empty = projectBoard(params);
    expect(empty.emptyBoardCandidateKeys).toEqual([feature]);
    expect(empty.availableRepos).toEqual([]);
    expect(empty.totalCount).toBe(0);

    const hidden = projectBoard({
      ...params,
      projects: { directories: [], expanded: [], workspaceBoardKeys: [projectKey("local", REPO)] },
    });
    expect(hidden.itemByKey.get(main)?.inBoard).toBe(true);
    expect(hidden.totalCount).toBe(0);
    expect(hidden.emptyBoardCandidateKeys).toEqual([]);
  });

  it("boards empty directories and worktrees by explicit key and expands scope with Show all workspaces", () => {
    const mainKey = worktreeKey("local", REPO);
    const repoKey = projectKey("local", REPO);
    const idleKey = worktreeKey("local", WT_A);
    const unboardedKey = worktreeKey("local", WT_B);
    const emptyDir = "/Users/me/empty";
    const emptyKey = worktreeKey("local", emptyDir);
    const otherDir = "/Users/me/other";
    const otherKey = worktreeKey("local", otherDir);
    const params = {
      hosts: [hostSnapshot([makeSession("s1", WT_B), makeSession("s2", otherDir)])],
      overviews: { local: makeOverview([
        makeEntry(REPO, { main: true, branch: "main" }),
        makeEntry(WT_A, { branch: "idle", moshi: false }),
        makeEntry(WT_B, { branch: "unboarded" }),
      ]) },
      projects: {
        directories: [],
        expanded: [],
        workspaceBoardKeys: [idleKey, repoKey, projectKey("local", emptyDir)],
        worktreeStatuses: { [mainKey]: "todo", [unboardedKey]: "completed" },
      },
    };

    const projection = projectBoard(params);
    expect(projection.filteredItems.map((item) => item.key)).toEqual([mainKey, emptyKey, idleKey]);
    expect(projection.laneViews.get("todo")?.items[0]).toMatchObject({ key: mainKey, inBoard: true, isWorktree: true });
    expect(projection.laneViews.get("in-progress")?.items).toMatchObject([
      { key: emptyKey, inBoard: true, isWorktree: false, sessions: [] },
      { key: idleKey, inBoard: true, isWorktree: true, sessions: [] },
    ]);
    expect(projection.unfilteredLaneIds.get("completed")).toEqual([]);
    expect(projection.unfilteredOrderedIds).toEqual([mainKey, emptyKey, idleKey]);
    expect(projection.availableRepos.map(({ repoKey, count }) => [repoKey, count])).toEqual([
      [repoKey, 2], [projectKey("local", emptyDir), 1],
    ]);
    expect(projection.itemByKey.get(unboardedKey)?.inBoard).toBe(false);

    const showAll = projectBoard({ ...params, filters: { showAllWorkspaces: true } });
    expect(new Set(showAll.filteredItems.map((item) => item.key))).toEqual(new Set([mainKey, idleKey, emptyKey, unboardedKey, otherKey]));
    expect(showAll.laneViews.get("completed")?.items[0]).toMatchObject({ key: unboardedKey, inBoard: false });
    expect(showAll.availableRepos.map(({ repoKey, count }) => [repoKey, count])).toEqual([
      [repoKey, 3], [projectKey("local", emptyDir), 1], [projectKey("local", otherDir), 1],
    ]);

    const filtered = projectBoard({
      ...params,
      filters: { showAllWorkspaces: true, hideMainCheckout: true, repoKeys: [repoKey] },
    });
    expect(filtered.filteredItems.map((item) => item.key)).toEqual([idleKey, unboardedKey]);
    expect(filtered.unfilteredOrderedIds).toEqual(showAll.unfilteredOrderedIds);
  });

  it("formats the repository path at each directory depth and searches the formatted label", () => {
    const key = worktreeKey("local", WT_A);
    const params = {
      overviews: { local: makeOverview([makeEntry(REPO, { main: true }), makeEntry(WT_A)]) },
      projects: {
        directories: [],
        expanded: [],
        workspaceBoardKeys: [key],
        workspaceBoardDisplay: { directoryPathDepth: 2 as const },
      },
    };
    expect(projectBoard(params).itemByKey.get(key)?.directoryLabel).toBe("me/app");
    expect(projectBoard({ ...params, display: { directoryPathDepth: 0 } }).itemByKey.get(key)?.directoryLabel).toBeUndefined();
    expect(projectBoard({ ...params, display: { directoryPathDepth: 1 } }).itemByKey.get(key)?.directoryLabel).toBe("app");
    expect(projectBoard({ ...params, display: { directoryPathDepth: 3 } }).itemByKey.get(key)?.directoryLabel).toBe("Users/me/app");
    expect(projectBoard({ ...params, query: "me/app" }).renderedItems.map((item) => item.key)).toEqual([key]);
  });

  it("resolves summaries from the initial summary, notes, earliest chat title, and first session", () => {
    const key = worktreeKey("local", WT_A);
    const notes = "  Saved notes  ";
    const chats: StructuredChatSummary[] = [{
      id: "later",
      hostId: "local",
      cwd: WT_A,
      agent: "claude",
      status: "stopped",
      title: "Later chat",
      createdAt: "2026-11-25T10:00:00.000Z",
    }, {
      id: "earlier",
      hostId: "local",
      cwd: WT_A,
      agent: "claude",
      status: "stopped",
      title: "  Earliest chat  ",
      createdAt: "2026-11-24T10:00:00.000Z",
      updatedAt: "2026-11-26T10:00:00.000Z",
    }];
    const projects = { directories: [], expanded: [], workspaceBoardKeys: [key] };
    const params = {
      hosts: [hostSnapshot([makeSession("s1", WT_A, { preview: "  First preview  ", displayName: "First session" })])],
      overviews: { local: makeOverview([makeEntry(REPO, { main: true }), makeEntry(WT_A)]) },
      projects,
      chats,
    };

    const saved = projectBoard({
      ...params,
      projects: { ...projects, worktreeDetails: { [key]: { initialSummary: "  Initial task  ", notes } } },
      query: "initial task",
    });
    expect(saved.renderedItems[0]).toMatchObject({ key, summary: "Initial task", notes });
    expect(saved.itemByKey.get(key)?.sourceWorktree?.details?.notes).toBe(notes);
    expect(projectBoard({
      ...params,
      projects: { ...projects, worktreeDetails: { [key]: { initialSummary: " ", notes } } },
    }).itemByKey.get(key)?.summary).toBe("Saved notes");
    expect(projectBoard(params).itemByKey.get(key)?.summary).toBe("Earliest chat");
    expect(projectBoard({ ...params, chats: [], query: "first preview" }).renderedItems[0]?.summary).toBe("First preview");
    expect(projectBoard({
      projects,
      hosts: [hostSnapshot([
        makeSession("s1", WT_A, { preview: " ", displayName: "  First session  " }),
        makeSession("s2", WT_A, { preview: "Second preview" }),
      ])],
    }).itemByKey.get(key)?.summary).toBe("First session");
  });

  it("projects worktrees and plain directories into status lanes with search and filters", () => {
    const keyA = worktreeKey("local", WT_A);
    const keyB = worktreeKey("local", WT_B);
    const overview: WorktreeOverview = {
      hostId: "local",
      directories: {
        [REPO]: { repo: REPO, worktree: REPO, top: true },
        [WT_A]: { repo: REPO, worktree: WT_A, top: true },
        [WT_B]: { repo: REPO, worktree: WT_B, top: true },
      },
      repos: [{
        path: REPO,
        worktrees: [
          makeEntry(REPO, { main: true, branch: "main" }),
          makeEntry(WT_A, { branch: "feat/auth" }),
          makeEntry(WT_B, { branch: "fix/scroll" }),
        ],
      }],
      checkedAt: 1,
    };
    const projects: SidebarProjectsState = {
      directories: [{ hostId: "local", path: "/Users/me" }],
      expanded: [],
      workspaceBoardKeys: [projectKey("local", REPO), keyA, keyB],
      worktreeStatuses: {
        [keyA]: "in-review",
        [keyB]: "completed",
      },
      sleepingWorktrees: [keyB],
    };

    const projection = buildWorkspaceBoardProjection({
      hosts: [hostSnapshot([makeSession("s1", REPO), makeSession("s2", WT_A, { agentType: "claude" })])],
      localHostIds: new Set(["local"]),
      projects,
      chats: [],
      overviews: { local: overview },
      paneParents: {},
      where: {},
      connectedSessionIds: new Set(["s2"]),
      unreadCompletedSessionIds: new Set(),
      query: "",
    });

    expect(projection.statuses.map((s) => s.id)).toEqual(["todo", "in-progress", "in-review", "completed"]);
    expect(projection.laneViews.get("in-review")?.items.map((item) => item.label)).toEqual(["feat/auth"]);
    expect(projection.laneViews.get("completed")?.items.map((item) => item.label)).toEqual(["fix/scroll"]);
    expect(projection.laneViews.get("in-progress")?.items.map((item) => item.label)).toContain("main");

    // Search narrows laneViews while preserving totalCount
    const searched = buildWorkspaceBoardProjection({
      hosts: [hostSnapshot([makeSession("s1", REPO), makeSession("s2", WT_A, { agentType: "claude" })])],
      localHostIds: new Set(["local"]),
      projects,
      chats: [],
      overviews: { local: overview },
      paneParents: {},
      where: {},
      connectedSessionIds: new Set(["s2"]),
      unreadCompletedSessionIds: new Set(),
      query: "auth",
    });
    expect(searched.hasQuery).toBe(true);
    expect(searched.matchCount).toBe(1);
    expect(searched.laneViews.get("in-review")?.items).toHaveLength(1);
    expect(searched.laneViews.get("completed")?.items).toHaveLength(0);
    expect(searched.laneViews.get("completed")?.totalCount).toBe(1);

    // Filter hideSleeping removes sleeping worktree B
    const filtered = buildWorkspaceBoardProjection({
      hosts: [hostSnapshot([makeSession("s1", REPO), makeSession("s2", WT_A)])],
      localHostIds: new Set(["local"]),
      projects,
      chats: [],
      overviews: { local: overview },
      paneParents: {},
      where: {},
      connectedSessionIds: new Set(),
      unreadCompletedSessionIds: new Set(),
      query: "",
      filters: { hideSleeping: true },
    });
    expect(filtered.laneViews.get("completed")?.items).toHaveLength(0);
  });

  it("keeps card identity stable across Git discovery and keeps sessions filed in user folders on the board", () => {
    const dirKey = worktreeKey("local", REPO);
    const projects: SidebarProjectsState = {
      directories: [],
      expanded: [],
      folders: [{ id: "f1", name: "My Group", items: ["s1"] }],
      workspaceBoardKeys: [projectKey("local", REPO)],
      worktreeStatuses: { [dirKey]: "in-review" },
      pinnedWorktrees: [{ hostId: "local", path: REPO }],
    };

    // Before Git overview arrives: plain directory still uses worktreeKey(hostId, path)
    const beforeOverview = buildWorkspaceBoardProjection({
      hosts: [hostSnapshot([makeSession("s1", REPO)])],
      localHostIds: new Set(["local"]),
      projects,
      chats: [],
      overviews: {},
      paneParents: {},
      where: {},
      connectedSessionIds: new Set(),
      unreadCompletedSessionIds: new Set(),
      query: "",
    });
    const beforeCard = beforeOverview.itemByKey.get(dirKey);
    expect(beforeCard).toBeDefined();
    expect(beforeCard?.inBoard).toBe(true);
    expect(beforeCard?.workspaceStatus).toBe("in-review");
    expect(beforeCard?.pinned).toBe(true);
    expect(beforeCard?.sessions.map((s) => s.id)).toEqual(["s1"]);

    // After Git overview arrives: same key, same status, still pinned, filed session still present
    const overview: WorktreeOverview = {
      hostId: "local",
      directories: { [REPO]: { repo: REPO, worktree: REPO, top: true } },
      repos: [{ path: REPO, worktrees: [makeEntry(REPO, { main: true, branch: "main" })] }],
      checkedAt: 2,
    };
    const afterOverview = buildWorkspaceBoardProjection({
      hosts: [hostSnapshot([makeSession("s1", REPO)])],
      localHostIds: new Set(["local"]),
      projects,
      chats: [],
      overviews: { local: overview },
      paneParents: {},
      where: {},
      connectedSessionIds: new Set(),
      unreadCompletedSessionIds: new Set(),
      query: "",
    });
    const afterCard = afterOverview.itemByKey.get(dirKey);
    expect(afterCard).toBeDefined();
    expect(afterCard?.inBoard).toBe(true);
    expect(afterCard?.isWorktree).toBe(true);
    expect(afterCard?.workspaceStatus).toBe("in-review");
    expect(afterCard?.pinned).toBe(true);
    expect(afterCard?.sessions.map((s) => s.id)).toEqual(["s1"]);
  });

  it("reserves 'none' status IDs and cleans up removed statuses, hosts, hidden projects, and deleted worktrees", () => {
    expect(normalizeWorkspaceStatuses([{ id: "none", label: "None" }])[0]?.id).toBe("status");
    expect(makeWorkspaceStatusId("None", [])).toBe("status");
    expect(MAX_WORKSPACE_STATUSES).toBe(24);

    const keyA = worktreeKey("local", WT_A);
    const keyB = worktreeKey("local", WT_B);
    const keyRemote = worktreeKey("remote", "/srv/app");
    const legacyDirKey = `local\u0000${REPO}`;
    const baseState: SidebarProjectsState = {
      directories: [{ hostId: "local", path: REPO }, { hostId: "remote", path: "/srv/app" }],
      expanded: [],
      workspaceStatuses: [
        { id: "todo", label: "Todo", color: "neutral", icon: "circle-dashed" },
        { id: "in-review", label: "Review", color: "amber", icon: "conductor-review" },
      ],
      worktreeStatuses: {
        [keyA]: "in-review",
        [keyB]: "review", // legacy alias for in-review
        [keyRemote]: "in-review",
      },
      worktreeManualOrders: {
        [keyA]: 2000,
        [legacyDirKey]: 1500,
        [keyRemote]: 1000,
      },
      workspaceBoardFilters: {
        hostIds: ["local", "remote"],
        repoKeys: [legacyDirKey, "remote\u0000/srv/app"],
      },
      pinnedWorktrees: [{ hostId: "local", path: WT_A }, { hostId: "remote", path: "/srv/app" }],
    };

    // Removing status remaps BOTH canonical and legacy alias entries, even for undiscovered/offline hosts
    const afterStatusRemoval = removeWorkspaceStatus(baseState, "in-review");
    expect(afterStatusRemoval.workspaceStatuses?.map((s) => s.id)).toEqual(["todo"]);
    expect(afterStatusRemoval.worktreeStatuses?.[keyA]).toBe("todo");
    expect(afterStatusRemoval.worktreeStatuses?.[keyB]).toBe("todo");
    expect(afterStatusRemoval.worktreeStatuses?.[keyRemote]).toBe("todo");

    // Removing host strips all host-scoped board metadata and filters
    const afterHostRemoval = removeHostFromSidebarProjects(baseState, "remote");
    expect(afterHostRemoval.worktreeStatuses?.[keyRemote]).toBeUndefined();
    expect(afterHostRemoval.worktreeManualOrders?.[keyRemote]).toBeUndefined();
    expect(afterHostRemoval.pinnedWorktrees).toEqual([{ hostId: "local", path: WT_A }]);
    expect(afterHostRemoval.workspaceBoardFilters?.hostIds).toEqual(["local"]);
    expect(afterHostRemoval.workspaceBoardFilters?.repoKeys).toEqual([legacyDirKey]);

    // hideProject cleans both 3-part and 2-part keys plus repoKeys filter
    const afterHide = hideProject(baseState, "local", REPO, [WT_A, WT_B]);
    expect(afterHide.worktreeManualOrders?.[legacyDirKey]).toBeUndefined();
    expect(afterHide.worktreeManualOrders?.[keyA]).toBeUndefined();
    expect(afterHide.workspaceBoardFilters?.repoKeys).toEqual(["remote\u0000/srv/app"]);

    // cleanDeletedWorktreeState cleans both 3-part worktreeKey and 2-part legacy key
    const afterDelete = cleanDeletedWorktreeState(baseState, "local", REPO);
    expect(afterDelete.worktreeManualOrders?.[legacyDirKey]).toBeUndefined();
    expect(afterDelete.workspaceBoardFilters?.repoKeys).toEqual(["remote\u0000/srv/app"]);

    // Deleting the default lane (in-progress) moves explicit in-progress cards to the same fallback as unassigned cards
    const defaultDeleteState: SidebarProjectsState = {
      directories: [],
      expanded: [],
      worktreeStatuses: { [keyA]: "in-progress" },
    };
    const afterDeleteDefault = removeWorkspaceStatus(defaultDeleteState, "in-progress");
    const explicitResolved = resolveWorkspaceStatusId(afterDeleteDefault.worktreeStatuses?.[keyA], afterDeleteDefault.workspaceStatuses!);
    const unassignedResolved = resolveWorkspaceStatusId(undefined, afterDeleteDefault.workspaceStatuses!);
    expect(explicitResolved).toBe("todo");
    expect(explicitResolved).toBe(unassignedResolved);
  });

  it("keeps sleeping unpinned plain directories visible on the board so Wake stays accessible", () => {
    const sleepingDir = "/Users/me/plain-dir";
    const sleepingKey = worktreeKey("local", sleepingDir);
    const projection = buildWorkspaceBoardProjection({
      hosts: [hostSnapshot([])],
      localHostIds: new Set(["local"]),
      projects: {
        directories: [],
        expanded: [],
        sleepingWorktrees: [sleepingKey],
      },
      filters: { showAllWorkspaces: true },
      chats: [],
      overviews: {},
      paneParents: {},
      where: {},
      connectedSessionIds: new Set(),
      unreadCompletedSessionIds: new Set(),
      query: "",
    });
    const card = projection.itemByKey.get(sleepingKey);
    expect(card).toBeDefined();
    expect(projection.renderedItems).toContain(card);
    expect(card?.sleeping).toBe(true);
    expect(card?.path).toBe(sleepingDir);
  });

  it("keeps status-only and sleeping linked worktrees visible without pinning them", () => {
    const statusKey = worktreeKey("local", WT_A);
    const sleepingKey = worktreeKey("local", WT_B);
    const legacyPath = "/Users/me/app-legacy";
    const legacyCardKey = worktreeKey("local", legacyPath);
    const overview: WorktreeOverview = {
      hostId: "local",
      directories: {
        [WT_A]: { repo: REPO, worktree: WT_A, top: true },
        [WT_B]: { repo: REPO, worktree: WT_B, top: true },
      },
      repos: [{
        path: REPO,
        worktrees: [
          makeEntry(REPO, { main: true }),
          makeEntry(WT_A, { moshi: false }),
          makeEntry(WT_B, { moshi: false }),
          makeEntry(legacyPath),
        ],
      }],
      checkedAt: 1,
    };
    const projection = buildWorkspaceBoardProjection({
      hosts: [hostSnapshot([])],
      localHostIds: new Set(["local"]),
      projects: {
        directories: [{ hostId: "remote", path: WT_A }],
        expanded: [],
        worktreeStatuses: { [statusKey]: "completed", [projectKey("local", legacyPath)]: "completed" },
        sleepingWorktrees: [sleepingKey],
      },
      filters: { showAllWorkspaces: true },
      chats: [],
      overviews: { local: overview },
      paneParents: {},
      where: {},
      connectedSessionIds: new Set(),
      unreadCompletedSessionIds: new Set(),
      query: "",
    });

    expect(projection.itemByKey.get(statusKey)).toMatchObject({ isWorktree: true, workspaceStatus: "completed", pinned: false });
    expect(projection.itemByKey.get(sleepingKey)).toMatchObject({ isWorktree: true, sleeping: true, pinned: false });
    expect(projection.itemByKey.get(legacyCardKey)).toMatchObject({ isWorktree: true, pinned: false });
    for (const key of [statusKey, sleepingKey, legacyCardKey]) {
      expect(projection.renderedItems).toContain(projection.itemByKey.get(key));
      expect(projection.itemByKey.get(key)?.sourceWorktree?.pinnedDirectories ?? []).toEqual([]);
    }
  });

  it("keeps idle worktrees with saved statuses, hides removed plain directories with only stopped chats, and isolates unknown-CWD from literal ~", () => {
    const doneKey = worktreeKey("local", WT_A);
    const hiddenDir = "/Users/me/hidden-plain";
    const overview: WorktreeOverview = {
      hostId: "local",
      directories: {
        [REPO]: { repo: REPO, worktree: REPO, top: true },
        [WT_A]: { repo: REPO, worktree: WT_A, top: true },
      },
      repos: [{
        path: REPO,
        worktrees: [
          makeEntry(REPO, { main: true, branch: "main" }),
          makeEntry(WT_A, { branch: "feat/done-idle", moshi: false }),
        ],
      }],
      checkedAt: 1,
    };
    const projection = buildWorkspaceBoardProjection({
      hosts: [hostSnapshot([
        makeSession("s-tilde", "~"),
        makeSession("s-unknown", ""),
      ])],
      localHostIds: new Set(["local"]),
      projects: {
        directories: [],
        expanded: [],
        worktreeStatuses: { [doneKey]: "completed" },
        hiddenProjects: [{ hostId: "local", path: hiddenDir }],
      },
      filters: { showAllWorkspaces: true },
      chats: [{
        id: "chat-stopped",
        agent: "claude",
        hostId: "local",
        cwd: hiddenDir,
        title: "Stopped chat",
        status: "stopped",
        createdAt: "2026-11-26T10:00:00.000Z",
        updatedAt: "2026-11-26T10:00:00.000Z",
      }],
      overviews: { local: overview },
      paneParents: {},
      where: {},
      connectedSessionIds: new Set(),
      unreadCompletedSessionIds: new Set(),
      query: "",
    });
    // Idle worktree with saved Done status stays on the board
    expect(projection.itemByKey.get(doneKey)?.workspaceStatus).toBe("completed");
    // Hidden plain directory with only a stopped chat stays hidden
    expect(projection.itemByKey.get(worktreeKey("local", hiddenDir))).toBeUndefined();
    // Both literal ~ and unknown-CWD sessions survive with distinct keys
    expect(projection.allItems.some((item) => item.sessions.some((s) => s.id === "s-tilde"))).toBe(true);
    expect(projection.allItems.some((item) => item.sessions.some((s) => s.id === "s-unknown"))).toBe(true);
  });
});
