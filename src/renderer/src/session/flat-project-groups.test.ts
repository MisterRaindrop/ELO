import { describe, expect, it } from "vitest";
import type { HostSnapshot, SessionRecord } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import type { WorktreeEntry, WorktreeOverview } from "../../../shared/worktrees";
import { buildFlatProjectGroups, type FlatProjectGroupsInput } from "./flat-project-groups";
import { deriveFolders, type SidebarDirectoryView } from "./folders";
import { projectKey } from "./projects";
import { applySidebarViewSettings } from "./sidebar-view";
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
});
