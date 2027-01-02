import { describe, expect, it } from "vitest";
import type { HostSnapshot, SessionRecord } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import type { WorktreeEntry, WorktreeOverview } from "../../../shared/worktrees";
import { buildFlatProjectGroups, projectSidebarRows, sortFlatProjectItems, type FlatProjectGroupsInput } from "./flat-project-groups";
import { deriveFolders, type SidebarDirectoryView } from "./folders";
import { projectKey } from "./projects";
import { applySidebarViewSettings, groupSidebarView } from "./sidebar-view";
import { type SidebarWorktreeView, worktreeKey } from "./worktree-groups";

const repo = "/src/cloudberry";
const time = "2026-12-01T02:00:00Z";
const defaults = { language: "en", localUser: "me", sessionNamesById: new Map<string, string>() } as const;

function host(id: string): HostSnapshot {
  return {
    host: {
      id, displayName: id, address: id === "mac" ? "localhost" : id, sshPort: 22, username: "me",
      authKind: "ssh-agent", preferredTransport: "ssh", createdAt: time, updatedAt: time,
    },
    runtimeState: "online",
    sessions: [],
  };
}

const session = (id: string, runtimeState: SessionRecord["runtimeState"] = "idle"): SessionRecord => ({
  id, runtimeState, hostId: "mac", provider: "tmux", remoteSessionId: `tmux-${id}`, lastActivityAt: time,
});
const chat = (id: string, status: StructuredChatSummary["status"] = "idle"): StructuredChatSummary => ({
  id, status, hostId: "mac", agent: "codex", cwd: repo, title: `Chat ${id}`, createdAt: time,
});
const tree = (path: string, entry: Partial<WorktreeEntry> = {}): SidebarWorktreeView => ({
  key: worktreeKey("mac", path), hostId: "mac", repo, sessions: [], chats: [], shownByUser: true,
  entry: { path, main: false, bare: false, locked: false, prunable: false, moshi: true, ...entry },
});
const directory = (path: string, extra: Partial<SidebarDirectoryView> = {}): SidebarDirectoryView => ({
  key: projectKey("mac", path), path, hostId: "mac", pinned: false, sessions: [], chats: [], ...extra,
});

function project(directories: SidebarDirectoryView[], overrides: Partial<FlatProjectGroupsInput> = {}) {
  const [machine] = deriveFolders([host("mac")], {});
  return buildFlatProjectGroups({
    ...defaults,
    folders: [{ ...machine, name: "My Mac", directories }],
    ...overrides,
  });
}

describe("buildFlatProjectGroups", () => {
  it("retains filtered host and directory order, including identical paths on different hosts", () => {
    const hosts = ["test-245", "hidden", "test-169", "mac"].map(host);
    const folders = deriveFolders(hosts, {
      folders: [{ id: "user", name: "Filed", items: [] }],
      directories: hosts.flatMap(({ host }) => [repo, "/src/alpha"].map((path) => ({ hostId: host.id, path }))),
    });
    const groups = buildFlatProjectGroups({
      ...defaults,
      folders: applySidebarViewSettings(folders, { hostIds: ["mac", "test-169", "test-245"], sortBy: "name" }),
    });
    expect(groups.map((g) => [g.hostName, g.repo, g.isLocal])).toEqual([
      ["test-245", "alpha", false], ["test-245", "cloudberry", false],
      ["test-169", "alpha", false], ["test-169", "cloudberry", false],
      ["mac", "alpha", true], ["mac", "cloudberry", true],
    ]);
    expect(groups[1].key).toBe("test-245\0/src/cloudberry");
    expect(groups[3].key).toBe("test-169\0/src/cloudberry");
    expect(groups.every((group) => group.key === group.directoryKey && !group.active)).toBe(true);
    expect(project([directory(""), directory("~")]).map((g) => g.repo)).toEqual(["My Mac", "My Mac"]);
  });

  it("keeps checkout rows before directory leftovers, skipping split panes and deduplicating by kind and id", () => {
    const main = tree(repo, { main: true, branch: "main" });
    const child = {
      ...tree("/wt/feature", { branch: "feature", head: "abcd123456" }),
      parentKey: main.key,
      sessions: [session("same", "working"), session("pane", "waiting")],
      chats: [chat("same", "waiting")],
    };
    const detached = { ...tree("/wt/fix", { head: "0123456789abcdef" }), sessions: [session("fix", "completed")] };
    const dir = directory(repo, {
      worktrees: { path: repo, worktrees: [main, child, detached], hidden: [] },
      sessions: [...child.sessions, ...detached.sessions, session("plain", "waiting"), session("split")],
      chats: [...child.chats, { ...chat("direct", "working"), updatedAt: "2026-12-02T02:00:00Z" }],
    });
    const [group] = project([dir], {
      paneParents: { pane: "same", split: "plain" },
      sessionNamesById: new Map([["same", "Compile"]]),
      unreadCompletedSessionIds: new Set(["same", "plain", "fix"]),
      overviews: { mac: {
        hostId: "mac", checkedAt: 1, directories: { [repo]: { repo, worktree: repo } },
        repos: [{ path: repo, worktrees: [main.entry, child.entry, detached.entry] }],
      } },
    });
    expect(group.items.map((i) => [i.kind, i.title, i.branch, i.status])).toEqual([
      ["session", "Compile", "feature", "working"],
      ["chat", "Chat same", "feature", "waiting"],
      ["session", "tmux-fix", "01234567", "unread"],
      ["session", "tmux-plain", "main", "waiting"],
      ["chat", "Chat direct", "main", "working"],
    ]);
    expect(group.items[0].worktree).toBe(child);
    expect(group.items[0].session).toBe(child.sessions[0]);
    expect(group.items[1].chat).toBe(child.chats[0]);
    expect(group.items[0].activityMs).toBe(Date.parse(time));
    expect(group.items[4].activityMs).toBe(Date.parse("2026-12-02T02:00:00Z"));
    expect(group.items.every((i) => i.directoryPath === repo && i.directoryKey === dir.key)).toBe(true);
    expect(dir.sessions).toHaveLength(5);
  });

  it("resolves a directory alias through the overview hook even without visible worktrees", () => {
    const checkout = tree("/worktrees/next", { branch: "next" });
    const overview: WorktreeOverview = {
      hostId: "mac", checkedAt: 1, directories: { "/alias": { repo, worktree: checkout.entry.path } },
      repos: [{ path: repo, worktrees: [tree(repo, { main: true, branch: "main" }).entry, checkout.entry] }],
    };
    const [group] = project([directory("/alias", { sessions: [session("s")], chats: [chat("c")] })], {
      overviews: { overviews: { mac: overview }, refresh() {}, receive() {} },
    });
    expect(group.items.map((i) => i.branch)).toEqual(["next", "next"]);
  });

  it("keeps only visible empty linked worktrees and respects custom labels and manual unread state", () => {
    const linked = { ...tree("/wt/a", { branch: "topic", activityAt: 123 }), details: { title: "Review" } };
    const sleeping = { ...tree("/wt/b"), sleeping: true };
    const worktrees = [tree(repo, { main: true }), sleeping, linked, linked];
    const [quiet] = project([directory(repo, { worktrees: { path: repo, worktrees, hidden: [] } })]);
    expect(quiet.active).toBe(false);
    expect(quiet.items).toHaveLength(1);
    expect(quiet.items[0]).toMatchObject({
      kind: "worktree", id: linked.key, title: "Review", branch: "topic", status: "idle", activityMs: 123,
    });
    const unread = { ...linked, manualUnread: true };
    const [active] = project([directory(repo, { worktrees: { path: repo, worktrees: [unread], hidden: [] } })]);
    expect(active.items[0].status).toBe("unread");
    expect(active.active).toBe(true);
  });

  it("keeps live, selected and unread groups active while leaving dormant rows available", () => {
    const sleeping = { ...tree("/wt/sleep"), sleeping: true, sessions: [session("sleep")] };
    const directories = [
      directory("/live", { sessions: [session("live", "ready")] }),
      directory("/idle", { chats: [chat("idle")] }),
      directory("/ended", { sessions: [session("s", "disconnected")] }),
      directory("/stopped", { chats: [chat("c", "stopped"), chat("gone", "unavailable")] }),
      directory("/done", { sessions: [session("done", "completed")] }),
      directory(repo, { worktrees: { path: repo, worktrees: [sleeping], hidden: [] } }),
      directory("/empty"),
    ];
    const active = (overrides = {}) => project(directories, overrides).filter((g) => g.active).map((g) => g.repo);
    expect(active()).toEqual(["live", "idle"]);
    expect(active({ selectedSessionId: "c", activeChatId: "s" })).toEqual(["live", "idle"]);
    expect(active({ selectedSessionId: "s", activeChatId: "c", unreadCompletedSessionIds: new Set(["done"]) }))
      .toEqual(["live", "idle", "ended", "stopped", "done"]);
  });

  it("prefers semantic session and chat titles while preserving the original name in tooltip", () => {
    const [group] = project([directory(repo, {
      sessions: [session("s1", "working"), session("s2", "idle")],
      chats: [{ ...chat("c1", "idle"), title: "cloudberry-antigravity" }],
    })], {
      sessionNamesById: new Map([["s1", "ELO-25b8f153-antigravity"], ["s2", "ELO-38cd2f68-antigravity"]]),
      sessionTitlesById: new Map([
        ["s1", "Agy 桌面端语音调整"],
        ["chat:c1", "iOS UI Redesign Planning"],
      ]),
    });
    expect(group.items.map((item) => [item.kind, item.title, item.tooltip])).toEqual([
      ["session", "Agy 桌面端语音调整", "Agy 桌面端语音调整\nELO-25b8f153-antigravity"],
      ["session", "ELO-38cd2f68-antigravity", undefined],
      ["chat", "iOS UI Redesign Planning", "iOS UI Redesign Planning\ncloudberry-antigravity"],
    ]);
  });

  it("sorts conversations by recency descending across sessions and chats, or by name and manual order", () => {
    const oldest = { ...session("old", "idle"), lastActivityAt: "2026-12-01T01:00:00Z" };
    const middleChat = { ...chat("mid", "idle"), title: "Alpha chat", createdAt: "2026-12-01T02:00:00Z", updatedAt: "2026-12-01T03:00:00Z" };
    const brandNew = { ...session("fresh", "ready"), lastActivityAt: undefined, createdAt: "2026-12-01T04:00:00Z" };
    const [group] = project([directory(repo, {
      sessions: [oldest, brandNew],
      chats: [middleChat],
    })], {
      sessionNamesById: new Map([["old", "Oldest"], ["fresh", "Zeta weather"]]),
    });

    expect(sortFlatProjectItems(group, "recent").map((item) => item.title)).toEqual([
      "Zeta weather",
      "Alpha chat",
      "Oldest",
    ]);
    expect(sortFlatProjectItems(group, "name").map((item) => item.title)).toEqual([
      "Alpha chat",
      "Oldest",
      "Zeta weather",
    ]);
    expect(sortFlatProjectItems(group, "manual", {
      [group.key]: ["session:old", "chat:mid", "session:fresh"],
    }).map((item) => item.title)).toEqual([
      "Oldest",
      "Alpha chat",
      "Zeta weather",
    ]);

    // Actively working rows ("now") stay ahead of non-working rows even if their saved timestamp is older.
    const workingOldTimestamp = { ...session("work-now", "working"), lastActivityAt: "2026-12-01T00:30:00Z" };
    const [withWorking] = project([directory(repo, {
      sessions: [oldest, workingOldTimestamp, brandNew],
      chats: [middleChat],
    })], {
      sessionNamesById: new Map([["old", "Oldest"], ["fresh", "Zeta weather"], ["work-now", "Live run"]]),
    });
    expect(sortFlatProjectItems(withWorking, "recent").map((item) => item.title)).toEqual([
      "Live run",
      "Zeta weather",
      "Alpha chat",
      "Oldest",
    ]);

    // Working rows stay first even when all timestamps are missing.
    const [tied] = project([directory(repo, {
      sessions: [
        { ...session("idle-a", "idle"), lastActivityAt: undefined },
        { ...session("work-b", "working"), lastActivityAt: undefined },
        { ...session("wait-c", "waiting"), lastActivityAt: undefined },
      ],
    })]);
    expect(sortFlatProjectItems(tied, "recent").map((item) => item.id)).toEqual(["work-b", "wait-c", "idle-a"]);
  });

  it("sorts items across projects and hosts by recency or name inside status and ungrouped sections", () => {
    const firstDir = directory("/src/alpha", {
      sessions: [
        { ...session("old-a", "idle"), lastActivityAt: "2026-12-01T01:00:00Z" },
        { ...session("work-a", "working"), lastActivityAt: "2026-12-01T00:10:00Z" },
      ],
      chats: [{ ...chat("mid-a", "idle"), title: "Beta chat", updatedAt: "2026-12-01T03:00:00Z" }],
    });
    const secondDir = directory("/src/zeta", {
      sessions: [{ ...session("recent-z", "idle"), lastActivityAt: "2026-12-01T05:00:00Z" }],
      chats: [{ ...chat("fresh-z", "idle"), title: "Alpha chat", updatedAt: "2026-12-01T06:00:00Z" }],
    });
    const [machine] = deriveFolders([host("mac")], {});
    const folders = [{ ...machine, name: "My Mac", directories: [firstDir, secondDir] }];
    const groups = buildFlatProjectGroups({
      ...defaults,
      folders,
      sessionNamesById: new Map([
        ["old-a", "Oldest"],
        ["work-a", "Working now"],
        ["recent-z", "Recent session"],
      ]),
    });

    // Omitted sortBy defaults to "recent": working ("now") -> 06:00 -> 05:00 -> 03:00 -> 01:00.
    const statusProjects = { directories: [], expanded: [], sidebarViewSettings: { groupBy: "status" as const } };
    const statusWorkflow = groupSidebarView(folders, statusProjects.sidebarViewSettings, statusProjects, new Set());
    const statusView = projectSidebarRows(groups, statusProjects, statusWorkflow, {});
    expect(statusView.sections).toHaveLength(1);
    expect(statusView.sections![0].items.map((item) => item.title)).toEqual([
      "Working now",
      "Alpha chat",
      "Recent session",
      "Beta chat",
      "Oldest",
    ]);

    // Name sort orders rows alphabetically across checkouts in flat ("none") mode too.
    const nameProjects = { directories: [], expanded: [], sidebarViewSettings: { groupBy: "none" as const, sortBy: "name" as const } };
    const nameWorkflow = groupSidebarView(folders, nameProjects.sidebarViewSettings, nameProjects, new Set());
    const nameView = projectSidebarRows(groups, nameProjects, nameWorkflow, {});
    expect(nameView.sections![0].items.map((item) => item.title)).toEqual([
      "Alpha chat",
      "Beta chat",
      "Oldest",
      "Recent session",
      "Working now",
    ]);
  });

  it("keeps sidebar row status working while an idle chat still has active background tasks or subagents", () => {
    const bgChat: StructuredChatSummary = {
      ...chat("bg", "idle"),
      agent: "antigravity",
      runningSummary: { revision: 1, backgroundTaskCount: 1, subagentCount: 0, totalCount: 1 },
    };
    const doneChat: StructuredChatSummary = {
      ...chat("done", "idle"),
      agent: "antigravity",
      runningSummary: { revision: 2, backgroundTaskCount: 0, subagentCount: 0, totalCount: 1 },
    };
    const [group] = project([directory(repo, { chats: [bgChat, doneChat] })]);
    expect(group.items.map((item) => [item.id, item.status])).toEqual([
      ["bg", "working"],
      ["done", "idle"],
    ]);
  });
});
