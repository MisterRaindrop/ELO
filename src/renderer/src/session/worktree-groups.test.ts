import { describe, expect, it } from "vitest";
import type { HostSnapshot, SessionRecord, SidebarProjectsState } from "../../../shared/contracts";
import { hostConnectionKey } from "../../../shared/session-keeper";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import type { WorktreeEntry, WorktreeOverview } from "../../../shared/worktrees";
import { deriveFolders, type SidebarFolderView } from "./folders";
import {
  addWorkspaceBoardKeys,
  buildWorktreeTree,
  cleanDeletedWorktreeState,
  getEligibleParents,
  getWorktreeDescendants,
  groupWorktrees,
  hideProject,
  isPathMuted,
  mutedWorktreePaths,
  overviewDirectories,
  removeWorkspaceBoardKeys,
  setProjectGroup,
  setWorkspaceBoardDisplay,
  setWorktreeDetails,
  setWorktreeInitialSummary,
  setWorktreeParent,
  setWorktreeShown,
  setWorktreeSleeping,
  setWorktreeStatus,
  setWorktreeUnread,
  toggleWorktreeMuted,
  toggleWorktreePinned,
  unhideProject,
  worktreeAgentState,
  worktreeKey,
  worktreeLabel,
} from "./worktree-groups";

const REPO = "/home/me/moshihub";
const MOSHI = "/home/me/.moshi/worktrees/moshihub-1a2b3c4d";
const MOSHI_IDLE = "/home/me/.moshi/worktrees/moshihub-9f9f9f9f";
const CODEX = "/home/me/codex-task/moshihub-review";
const OLD = "/home/me/codex-task/moshihub-old";
const CLAUDE = `${REPO}/.claude/worktrees/fix`;

const at = (id: string, cwd?: string, extra: Partial<SessionRecord> = {}): SessionRecord => ({
  id, provider: "tmux", hostId: "mac", remoteSessionId: id, tmuxPane: id, displayName: id, runtimeState: "idle", ...(cwd ? { cwd } : {}), ...extra,
});
const mac = (sessions: SessionRecord[]): HostSnapshot => ({
  host: { id: "mac", displayName: "Mac", address: "localhost", sshPort: 22, username: "me", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" },
  runtimeState: "online",
  sessions,
});
const chat = (id: string, cwd: string): StructuredChatSummary => ({ id, hostId: "mac", agent: "codex", title: id, cwd, status: "waiting", createdAt: "2026-11-01T00:00:00Z" } as StructuredChatSummary);
const entry = (path: string, extra: Partial<WorktreeEntry> = {}): WorktreeEntry => ({ path, main: false, bare: false, locked: false, prunable: false, moshi: path.includes("/.moshi/"), ...extra });

/** What the host would answer for these worktrees: every directory under one resolves to it. */
function overview(worktrees: WorktreeEntry[], directories: string[]): WorktreeOverview {
  const found: WorktreeOverview["directories"] = {};
  const roots = [...worktrees].sort((left, right) => right.path.length - left.path.length);
  for (const directory of directories) {
    const root = roots.find((worktree) => directory === worktree.path || directory.startsWith(`${worktree.path}/`));
    if (root) found[directory] = { repo: REPO, worktree: root.path };
  }
  return { hostId: "mac", directories: found, repos: [{ path: REPO, worktrees }], checkedAt: 1 };
}

const main = entry(REPO, { main: true, branch: "main", status: { dirty: true } });

function group(sessions: SessionRecord[], worktrees: WorktreeEntry[], state: Partial<SidebarProjectsState> = {}, chats: StructuredChatSummary[] = [], paneParents: Record<string, string> = {}): SidebarFolderView {
  const projects: SidebarProjectsState = { directories: [], expanded: [], ...state };
  const folders = deriveFolders([mac(sessions)], projects, chats, paneParents);
  const directories = overviewDirectories(folders[0], {});
  return groupWorktrees(folders, { mac: overview(worktrees, directories) }, projects, paneParents)[0];
}

const shape = (folder: SidebarFolderView) => folder.directories.map((directory) => ({
  path: directory.path,
  sessions: directory.sessions.map((session) => session.id),
  ...(directory.worktrees ? {
    worktrees: directory.worktrees.worktrees.map((worktree) => [worktreeLabel(worktree.entry), worktree.sessions.map((session) => session.id), worktree.chats.map((item) => item.id)]),
    hidden: directory.worktrees.hidden.map((worktree) => worktree.path),
  } : {}),
}));

describe("groupWorktrees", () => {
  it("collects main-checkout subdirectories in its plain folder while it is the only checkout", () => {
    const sessions = [at("a", REPO), at("b", `${REPO}/src`)];
    const empty: SidebarProjectsState = { directories: [], expanded: [] };
    const folders = deriveFolders([mac(sessions)], empty);
    const grouped = groupWorktrees(folders, { mac: overview([main], [REPO, `${REPO}/src`]) }, {});
    expect(shape(grouped[0])).toEqual([{ path: REPO, sessions: ["a", "b"] }]);
  });

  it("keeps the folders and lists worktrees made elsewhere as hidden until a session works in one or the user shows it", () => {
    const folder = group([at("a", REPO)], [main, entry(CODEX, { branch: "review" }), entry(OLD, { head: "abcdef1234" }), entry("/gone", { prunable: true })]);
    expect(shape(folder)).toEqual([{ path: REPO, sessions: ["a"], worktrees: [], hidden: [CODEX, OLD] }]);
  });

  it("lets a linked worktree release its root, subdirectory and alias pins after grouping", () => {
    const alias = "/links/review/src";
    const nested = `${CODEX}/nested`;
    const retained = [{ hostId: "mac", path: `${CODEX}2` }, { hostId: "mac", path: nested }, { hostId: "lab", path: CODEX }];
    const projects: SidebarProjectsState = {
      directories: [CODEX, `${CODEX}/src`, alias].map((path) => ({ hostId: "mac", path })).concat(retained),
      expanded: [],
    };
    const sessions = [at("a", REPO)];
    const worktrees = [main, entry(CODEX, { branch: "review" }), entry(nested), entry(OLD)];
    const folders = deriveFolders([mac(sessions)], projects);
    const answer = overview(worktrees, overviewDirectories(folders[0], {}));
    answer.directories[alias] = { repo: REPO, worktree: CODEX };
    const [folder] = groupWorktrees(folders, { mac: answer }, projects);
    const review = folder.directories[0].worktrees!.worktrees.find((row) => row.entry.path === CODEX)!;
    expect(review).toMatchObject({ shownByUser: true, pinned: true });
    expect(review.pinnedDirectories).toEqual(expect.arrayContaining([CODEX, `${CODEX}/src`, alias]));

    const hidden = setWorktreeShown(projects, "mac", CODEX, false, review.pinnedDirectories);
    expect(hidden.directories).toEqual(retained);
    expect(group(sessions, worktrees, hidden).directories[0].worktrees?.hidden.map((row) => row.path)).toContain(CODEX);
  });

  it("omits prunable Moshi worktrees without items and keeps those with sessions or chats", () => {
    const chatPath = `${MOSHI}-chat`;
    const folder = group([at("a", REPO), at("terminal", `${MOSHI}/src`)], [
      main, entry(MOSHI_IDLE, { prunable: true }), entry(MOSHI, { prunable: true }), entry(chatPath, { prunable: true }),
    ], { pinnedWorktrees: [{ hostId: "mac", path: MOSHI_IDLE }] }, [chat("chat", chatPath)]);
    const repo = folder.directories[0].worktrees!;
    expect(repo.worktrees.map((row) => [row.entry.path, row.sessions.map((session) => session.id), row.chats.map((item) => item.id)])).toEqual([
      [REPO, ["a"], []], [MOSHI, ["terminal"], []], [chatPath, [], ["chat"]],
    ]);
    expect(repo.hidden).toEqual([]);
  });

  it("puts Moshi's worktrees under the repository's folder by default, the main checkout first, each with its sessions", () => {
    const folder = group(
      [at("main-1", REPO), at("wt-1", MOSHI), at("wt-2", `${MOSHI}/src/backend`), at("other", "/srv/else")],
      [main, entry(MOSHI, { branch: "moshi/1a2b3c4d" }), entry(MOSHI_IDLE, { branch: "moshi/9f9f9f9f" }), entry(CODEX, { branch: "review" })],
    );
    expect(shape(folder)).toEqual([
      {
        path: REPO,
        sessions: ["main-1", "wt-1", "wt-2"],
        worktrees: [["main", ["main-1"], []], ["moshi/1a2b3c4d", ["wt-1", "wt-2"], []], ["moshi/9f9f9f9f", [], []]],
        hidden: [CODEX],
      },
      { path: "/srv/else", sessions: ["other"] },
    ]);
    const repo = folder.directories[0].worktrees!;
    expect(repo.worktrees.map((worktree) => worktree.key)).toEqual([worktreeKey("mac", REPO), worktreeKey("mac", MOSHI), worktreeKey("mac", MOSHI_IDLE)]);
    expect(repo.worktrees[0].entry).toMatchObject({ main: true, status: { dirty: true } });
  });

  it("makes the repository's folder where its first worktree folder was when nobody works in the main checkout", () => {
    const folder = group([at("x", "/srv/x"), at("wt", `${MOSHI}/src`), at("y", "/srv/y")], [main, entry(MOSHI, { branch: "moshi/1a2b3c4d" })]);
    expect(folder.directories.map((directory) => [directory.key, directory.path])).toEqual([
      ["mac\u0000/srv/x", "/srv/x"],
      [`mac\u0000${REPO}`, REPO],
      ["mac\u0000/srv/y", "/srv/y"],
    ]);
    expect(shape(folder)[1].worktrees).toEqual([["main", [], []], ["moshi/1a2b3c4d", ["wt"], []]]);
  });

  it("shows a worktree made elsewhere while a session works in it, and one the user showed, marked so", () => {
    const folder = group([at("a", REPO), at("codex", CODEX)], [main, entry(CODEX, { branch: "review" }), entry(OLD, { branch: "old" })], { shownWorktrees: [{ hostId: "mac", path: OLD }, { hostId: "lab", path: CODEX }] });
    const repo = folder.directories[0].worktrees!;
    expect(repo.worktrees.map((worktree) => [worktree.entry.path, worktree.shownByUser])).toEqual([[REPO, false], [OLD, true], [CODEX, false]]);
    expect(repo.hidden).toEqual([]);
  });

  it("knows the main checkout's folder when its sessions reach it through a link", () => {
    const sessions = [at("a", "/links/app"), at("wt", MOSHI)];
    const empty: SidebarProjectsState = { directories: [], expanded: [] };
    const folders = deriveFolders([mac(sessions)], empty);
    const answer = overview([main, entry(MOSHI, { branch: "moshi/1a2b3c4d" })], [MOSHI]);
    answer.directories["/links/app"] = { repo: REPO, worktree: REPO, top: true };
    const [folder] = groupWorktrees(folders, { mac: answer }, {});
    // One folder, shown at the path the sessions use.
    expect(shape(folder)).toEqual([{ path: "/links/app", sessions: ["a", "wt"], worktrees: [["main", ["a"], []], ["moshi/1a2b3c4d", ["wt"], []]], hidden: [] }]);
  });

  it("shows Moshi's worktrees in a repository folder made for them when only a subdirectory of the main checkout has sessions", () => {
    const folder = group([at("x", "/srv/x"), at("src", `${REPO}/src`)], [main, entry(MOSHI_IDLE, { branch: "moshi/9f9f9f9f" }), entry(CODEX, { branch: "review" })]);
    expect(shape(folder)).toEqual([
      { path: "/srv/x", sessions: ["x"] },
      { path: REPO, sessions: ["src"], worktrees: [["main", ["src"], []], ["moshi/9f9f9f9f", [], []]], hidden: [CODEX] },
    ]);
    expect(folder.directories[1].key).toBe(`mac\u0000${REPO}`);
    expect(shape(group([at("src", `${REPO}/src`)], [main, entry(CODEX, { branch: "review" })]))).toEqual([{ path: REPO, sessions: ["src"], worktrees: [], hidden: [CODEX] }]);
  });

  it("puts /repo/src under the main-checkout row", () => {
    const folder = group([at("a", REPO), at("src", `${REPO}/src`), at("wt", MOSHI)], [main, entry(MOSHI, { branch: "moshi/1a2b3c4d" })]);
    expect(shape(folder)).toEqual([{ path: REPO, sessions: ["a", "src", "wt"], worktrees: [["main", ["a", "src"], []], ["moshi/1a2b3c4d", ["wt"], []]], hidden: [] }]);
  });

  it("sorts the sessions of a kept main checkout into the worktrees nested inside it", () => {
    const folder = group([at("a", `${REPO}/src`), at("claude", CLAUDE)], [main, entry(CLAUDE, { branch: "claude/fix" })], { directories: [{ hostId: "mac", path: REPO }] });
    expect(shape(folder)).toEqual([{ path: REPO, sessions: ["a", "claude"], worktrees: [["main", ["a"], []], ["claude/fix", ["claude"], []]], hidden: [] }]);
    expect(folder.directories[0].pinned).toBe(true);
  });

  it("includes sessions in pinned subdirectories in their checkout row", () => {
    const folder = group([at("a", REPO), at("deep", `${MOSHI}/docs`)], [main, entry(MOSHI, { branch: "moshi/1a2b3c4d" })], { directories: [{ hostId: "mac", path: `${MOSHI}/docs` }] });
    expect(shape(folder).map((directory) => directory.path)).toEqual([REPO]);
    expect(shape(folder)[0].worktrees).toEqual([["main", ["a"], []], ["moshi/1a2b3c4d", ["deep"], []]]);
  });

  it("puts /repo/.worktrees/feat/pkg under feat rather than main, even inside a pinned main subdirectory", () => {
    const feat = `${REPO}/.worktrees/feat`;
    const folder = group([at("src", `${REPO}/src/`), at("pkg", `${feat}/pkg/`)], [main, entry(feat, { branch: "feat" })], {
      directories: [{ hostId: "mac", path: REPO }, { hostId: "mac", path: `${REPO}/.worktrees` }],
    }, [chat("main-chat", `${REPO}/src`), chat("feat-chat", `${feat}/pkg`)]);
    expect(shape(folder)).toEqual([{ path: REPO, sessions: ["src", "pkg"], worktrees: [["main", ["src"], ["main-chat"]], ["feat", ["pkg"], ["feat-chat"]]], hidden: [] }]);
  });

  it("keeps /repo2 outside /repo and leaves unrelated directory folders in order", () => {
    const folder = group([at("before", "/before"), at("src", `${REPO}/src`), at("sibling", `${REPO}2`), at("after", "/after")], [main, entry(MOSHI)]);
    expect(shape(folder).map(({ path, sessions }) => [path, sessions])).toEqual([["/before", ["before"]], [REPO, ["src"]], [`${REPO}2`, ["sibling"]], ["/after", ["after"]]]);
  });

  it("keeps the same paths on different machines in their own checkout rows", () => {
    const state: SidebarProjectsState = { directories: [], expanded: [] };
    const remote = mac([at("remote", `${REPO}/src`, { hostId: "remote" })]);
    remote.host = { ...remote.host, id: "remote" };
    const folders = deriveFolders([mac([at("local", `${REPO}/src`)]), remote], state);
    const answer = overview([main, entry(MOSHI)], [`${REPO}/src`]);
    const grouped = groupWorktrees(folders, { mac: answer, remote: { ...answer, hostId: "remote" } }, state);
    expect(grouped.map((folder) => shape(folder)[0])).toEqual([
      { path: REPO, sessions: ["local"], worktrees: [["main", ["local"], []], [worktreeLabel(entry(MOSHI)), [], []]], hidden: [] },
      { path: REPO, sessions: ["remote"], worktrees: [["main", ["remote"], []], [worktreeLabel(entry(MOSHI)), [], []]], hidden: [] },
    ]);
    expect(grouped.map((folder) => folder.directories[0].worktrees!.worktrees[0].key)).toEqual([worktreeKey("mac", REPO), worktreeKey("remote", REPO)]);
  });

  it("gives a nested repository its own row even when a pinned outer directory collected its sessions", () => {
    const nested = `${REPO}/vendor/inner`;
    const state: SidebarProjectsState = { directories: [{ hostId: "mac", path: REPO }], expanded: [] };
    const folders = deriveFolders([mac([at("outer", `${REPO}/src`), at("inner", `${nested}/pkg`)])], state, [chat("inner-chat", `${nested}/docs`)]);
    const answer = overview([main, entry(MOSHI)], [REPO, `${REPO}/src`]);
    answer.repos.push({ path: nested, worktrees: [entry(nested, { main: true, branch: "inner" })] });
    answer.directories[`${nested}/pkg`] = { repo: nested, worktree: nested };
    answer.directories[`${nested}/docs`] = { repo: nested, worktree: nested };
    const [folder] = groupWorktrees(folders, { mac: answer }, state);
    expect(shape(folder)).toEqual([
      { path: REPO, sessions: ["outer"], worktrees: [["main", ["outer"], []], [worktreeLabel(entry(MOSHI)), [], []]], hidden: [] },
      { path: nested, sessions: ["inner"] },
    ]);
    expect(folder.directories[1].chats.map((item) => item.id)).toEqual(["inner-chat"]);
  });

  it("uses resolved symlink paths for subdirectories and the nearest known checkout when no directory answer exists", () => {
    const feat = `${REPO}/.worktrees/feat`;
    const state: SidebarProjectsState = { directories: [], expanded: [] };
    const folders = deriveFolders([mac([at("linked-src", "/links/app/src/"), at("pkg", `${feat}/pkg/`), at("sibling", `${REPO}2`)])], state);
    const answer = overview([main, entry(feat, { branch: "feat" })], []);
    answer.directories["/links/app/src"] = { repo: REPO, worktree: REPO };
    const [folder] = groupWorktrees(folders, { mac: answer }, state);
    expect(shape(folder)).toEqual([
      { path: REPO, sessions: ["linked-src", "pkg"], worktrees: [["main", ["linked-src"], []], ["feat", ["pkg"], []]], hidden: [] },
      { path: `${REPO}2`, sessions: ["sibling"] },
    ]);
  });

  it("keeps a split tab's panes with their tab, and puts chats in the worktree they work in", () => {
    const folder = group([at("tab", MOSHI), at("pane", REPO)], [main, entry(MOSHI, { branch: "moshi/1a2b3c4d" })], {}, [chat("c", `${MOSHI}/src`)], { pane: "tab" });
    expect(shape(folder)[0].worktrees).toEqual([["main", [], []], ["moshi/1a2b3c4d", ["tab", "pane"], ["c"]]]);
  });

  it("does nothing for a machine without an answer yet, or for the user's own folders", () => {
    const state: SidebarProjectsState = { directories: [], expanded: [], folders: [{ id: "f", name: "F", items: [] }] };
    const folders = deriveFolders([mac([at("a", MOSHI)])], state);
    expect(groupWorktrees(folders, {}, {})).toEqual(folders);
  });
});

describe("a worktree's row", () => {
  it("shows active child work under an idle Antigravity parent ahead of unread and failed states", () => {
    const parent = at("parent", undefined, {
      agentType: "antigravity",
      subagents: [{ id: "codex", source: "hook-nested", agent: "codex", state: "working", updatedAtMs: 1 }],
    });
    const view = { sessions: [parent, at("failed", undefined, { runtimeState: "failed" })], chats: [], manualUnread: true };
    expect(worktreeAgentState(view, new Set([parent.id]))).toBe("working");
    parent.subagents!.push({ id: "approval", source: "hook-subagent", state: "waiting", attention: "permission", updatedAtMs: 2 });
    expect(worktreeAgentState(view, new Set([parent.id]))).toBe("waiting");
    parent.runtimeState = "working";
    expect(worktreeAgentState(view, new Set())).toBe("waiting");
  });

  it("ignores completed and failed children and keeps a waiting parent's priority over child work", () => {
    const parent = at("parent", undefined, {
      subagents: [
        { id: "done", source: "program-status", state: "done", updatedAtMs: 1 },
        { id: "error", source: "process-tree", state: "error", updatedAtMs: 2 },
      ],
    });
    const view = { sessions: [parent], chats: [] };
    expect(worktreeAgentState(view, new Set())).toBeUndefined();
    parent.runtimeState = "waiting";
    parent.subagents!.push({ id: "working", source: "hook-nested", state: "working", updatedAtMs: 3 });
    expect(worktreeAgentState(view, new Set())).toBe("waiting");
  });

  it("shows the most urgent state of what works in it", () => {
    const unread = new Set(["done"]);
    expect(worktreeAgentState({ sessions: [at("i"), at("w", undefined, { runtimeState: "working" }), at("q", undefined, { runtimeState: "waiting" })], chats: [] }, unread)).toBe("waiting");
    expect(worktreeAgentState({ sessions: [at("done"), at("f", undefined, { runtimeState: "failed" })], chats: [] }, unread)).toBe("unread");
    expect(worktreeAgentState({ sessions: [at("i")], chats: [chat("c", "/x")] }, unread)).toBe("waiting");
    expect(worktreeAgentState({ sessions: [at("i")], chats: [] }, unread)).toBeUndefined();
  });

  it("is named after its branch, else its detached commit, else its folder", () => {
    expect(worktreeLabel({ path: "/a/b", branch: "feat/x" })).toBe("feat/x");
    expect(worktreeLabel({ path: "/a/b", head: "0123456789abcdef" })).toBe("01234567");
    expect(worktreeLabel({ path: "/a/b" })).toBe("b");
  });
});

describe("shown worktrees", () => {
  it("are kept per host, each once", () => {
    const base: SidebarProjectsState = { directories: [], expanded: [] };
    const shown = setWorktreeShown(setWorktreeShown(base, "mac", OLD, true), "mac", OLD, true);
    expect(shown.shownWorktrees).toEqual([{ hostId: "mac", path: OLD }]);
    expect(setWorktreeShown(shown, "mac", OLD, false)).toEqual(base);
  });
});

describe("worktree lifecycle, metadata, pinning, hierarchy and hidden projects", () => {
  it("pins linked worktrees to the top after main checkout and keeps pinned external worktrees visible", () => {
    const base: SidebarProjectsState = { directories: [], expanded: [] };
    const pinned = toggleWorktreePinned(base, "mac", OLD);
    const folder = group(
      [at("a", REPO)],
      [main, entry(MOSHI, { branch: "moshi/1" }), entry(OLD, { branch: "old" })],
      pinned,
    );
    const rows = folder.directories[0].worktrees!.worktrees;
    expect(rows.map((w) => [w.entry.path, Boolean(w.pinned)])).toEqual([
      [REPO, false],
      [OLD, true],
      [MOSHI, false],
    ]);
    expect(toggleWorktreePinned(pinned, "mac", OLD)).toEqual(base);
  });

  it("tracks sleeping, manual unread, muted, workflow status, and custom details", () => {
    let state: SidebarProjectsState = { directories: [], expanded: [] };
    const key = worktreeKey("mac", MOSHI);
    state = setWorktreeSleeping(state, [key], true);
    state = setWorktreeUnread(state, key, true);
    state = toggleWorktreeMuted(state, key);
    state = setWorktreeStatus(state, key, "review");
    state = setWorktreeDetails(state, key, { title: "Auth PR", notes: "check oauth" });

    const folder = group([at("a", REPO)], [main, entry(MOSHI, { branch: "moshi/1" })], state);
    const wt = folder.directories[0].worktrees!.worktrees[1];
    expect(wt.sleeping).toBe(true);
    expect(wt.manualUnread).toBe(true);
    expect(wt.muted).toBe(true);
    expect(wt.workflowStatus).toBe("review");
    expect(worktreeLabel(wt.entry, wt.details)).toBe("Auth PR");
    expect(worktreeAgentState(wt, new Set())).toBe("unread");

    const muted = mutedWorktreePaths(state);
    expect(muted).toEqual([{ hostId: "mac", path: MOSHI }]);
    expect(isPathMuted(muted, "mac", `${MOSHI}/src`)).toBe(true);
    expect(isPathMuted(muted, "mac", REPO)).toBe(false);
    expect(isPathMuted(muted, "other", MOSHI)).toBe(false);
  });

  it("builds nested parent-child trees, blocks cycles, and promotes children on deletion", () => {
    let state: SidebarProjectsState = { directories: [], expanded: [] };
    const mainKey = worktreeKey("mac", REPO);
    const parentKey = worktreeKey("mac", MOSHI);
    const childKey = worktreeKey("mac", MOSHI_IDLE);

    state = setWorktreeParent(state, parentKey, mainKey);
    state = setWorktreeParent(state, childKey, parentKey);
    // Refuses cycle: main cannot become child of its descendant.
    expect(setWorktreeParent(state, mainKey, childKey)).toBe(state);
    expect(getWorktreeDescendants(state.worktreeParents, mainKey)).toEqual([parentKey, childKey]);

    const folder = group(
      [at("a", REPO)],
      [main, entry(MOSHI, { branch: "p" }), entry(MOSHI_IDLE, { branch: "c" })],
      state,
    );
    const rows = folder.directories[0].worktrees!.worktrees;
    expect(getEligibleParents(rows, state.worktreeParents, parentKey).map((w) => w.key)).toEqual([mainKey]);

    const tree = buildWorktreeTree(rows, state.worktreeParents);
    expect(tree).toHaveLength(1);
    expect(tree[0].worktree.key).toBe(mainKey);
    expect(tree[0].descendantCount).toBe(2);
    expect(tree[0].children[0].worktree.key).toBe(parentKey);
    expect(tree[0].children[0].children[0].worktree.key).toBe(childKey);

    // Deleting middle parent promotes child to grandparent.
    const cleaned = cleanDeletedWorktreeState(state, "mac", MOSHI);
    expect(cleaned.worktreeParents).toEqual({ [childKey]: mainKey });
  });

  it("hides removed projects even with stopped chats and cleans all associated worktree metadata across worktreePaths", () => {
    const mainKey = worktreeKey("mac", REPO);
    const moshiKey = worktreeKey("mac", MOSHI);
    const otherKey = worktreeKey("mac", "/home/me/other");
    let state: SidebarProjectsState = {
      directories: [
        { hostId: "mac", path: REPO },
        { hostId: "mac", path: MOSHI },
        { hostId: "mac", path: "/home/me/other" },
      ],
      expanded: [],
    };
    state = setWorktreeShown(state, "mac", OLD, true);
    state = toggleWorktreePinned(state, "mac", MOSHI);
    state = setWorktreeSleeping(state, [moshiKey, otherKey], true);
    state = setWorktreeUnread(state, moshiKey, true);
    state = toggleWorktreeMuted(state, moshiKey);
    state = setWorktreeStatus(state, moshiKey, "review");
    state = setWorktreeDetails(state, moshiKey, { title: "Alias", notes: "Notes" });
    state = setWorktreeParent(state, moshiKey, mainKey);
    state = setProjectGroup(state, `mac\u0000${REPO}`, "f1");
    state = setProjectGroup(state, "mac\u0000/home/me/other", "f2");

    state = hideProject(state, "mac", REPO, [REPO, MOSHI, OLD]);
    expect(state.directories).toEqual([{ hostId: "mac", path: "/home/me/other" }]);
    expect(state.hiddenProjects).toEqual([{ hostId: "mac", path: REPO }]);
    expect(state.shownWorktrees).toBeUndefined();
    expect(state.pinnedWorktrees).toBeUndefined();
    expect(state.sleepingWorktrees).toEqual([otherKey]);
    expect(state.unreadWorktrees).toBeUndefined();
    expect(state.mutedWorktrees).toBeUndefined();
    expect(state.worktreeStatuses).toBeUndefined();
    expect(state.worktreeDetails).toBeUndefined();
    expect(state.worktreeParents).toBeUndefined();
    expect(state.worktreeGroups).toEqual({ "mac\u0000/home/me/other": "f2" });

    // Hidden project with only stopped / unavailable chats stays hidden.
    const stoppedChat = { ...chat("c-stopped", REPO), status: "stopped" as const };
    const unavailableChat = { ...chat("c-unavail", MOSHI), status: "unavailable" as const };
    const hiddenFolder = group([], [main, entry(MOSHI, { branch: "moshi/1" })], state, [stoppedChat, unavailableChat]);
    expect(hiddenFolder.directories.map((d) => d.path)).toEqual(["/home/me/other"]);

    // Active chat brings the project back into the sidebar.
    const activeChat = { ...chat("c-active", REPO), status: "waiting" as const };
    const visibleFolder = group([], [main, entry(MOSHI, { branch: "moshi/1" })], state, [stoppedChat, activeChat]);
    expect(visibleFolder.directories.some((d) => d.path === REPO)).toBe(true);

    const restored = unhideProject(state, "mac", REPO);
    expect(restored.hiddenProjects).toBeUndefined();
  });
});

it("applies directory order after repo synthesis and scoped session/chat orders inside each checkout", () => {
  const state: Partial<SidebarProjectsState> = {
    directoryOrders: { mac: ["/outside", REPO] },
    sessionOrders: {
      [`mac\0${MOSHI}`]: ["chat:x", "session:b", "session:a"],
      [`mac\0${REPO}`]: ["session:main-b", "chat:root", "session:main-a"],
    },
  };
  const sessions = [at("a", MOSHI), at("outside", "/outside"), at("b", MOSHI), at("new", MOSHI), at("main-a", REPO), at("main-b", REPO), at("extra", "/extra")];
  const chats = [chat("x", MOSHI), chat("new", MOSHI), chat("root", REPO)];
  const result = group(sessions, [main, entry(MOSHI)], state, chats);
  expect(result.directories.map((view) => view.path)).toEqual(["/outside", REPO, "/extra"]);
  const trees = result.directories[1].worktrees!.worktrees;
  expect(trees[0].sessions.map((item) => item.id)).toEqual(["main-b", "main-a"]);
  expect(trees[1].sessions.map((item) => item.id)).toEqual(["b", "a", "new"]);
  expect(trees[1].chats.map((item) => item.id)).toEqual(["x", "new"]);
  expect(group([...sessions].reverse(), [main, entry(MOSHI)], state, chats).directories.map((view) => view.path)).toEqual(["/outside", REPO, "/extra"]);
});

it("cleans removed project and deleted worktree keys from sidebarViewSettings.repoKeys", () => {
  const hidden = hideProject({
    directories: [{ hostId: "mac", path: REPO }],
    expanded: [],
    sidebarViewSettings: { repoKeys: [`mac\0${REPO}`, "mac\0/other"], hideSleeping: true },
  }, "mac", REPO, [MOSHI]);
  expect(hidden.sidebarViewSettings).toEqual({ repoKeys: ["mac\0/other"], hideSleeping: true });

  const emptied = cleanDeletedWorktreeState({
    directories: [],
    expanded: [],
    sidebarViewSettings: { repoKeys: [`mac\0${MOSHI}`] },
    workspaceBoardKeys: [worktreeKey("mac", MOSHI)],
    worktreeDetails: { [worktreeKey("mac", MOSHI)]: { initialSummary: "first task" } },
  }, "mac", MOSHI);
  expect(emptied.sidebarViewSettings).toBeUndefined();
  expect(emptied.workspaceBoardKeys).toBeUndefined();
  expect(emptied.worktreeDetails).toBeUndefined();
});

it("manages opt-in workspaceBoardKeys, display settings, and write-once initialSummary independently of sidebar statuses", () => {
  const key = worktreeKey("mac", MOSHI);
  let state: SidebarProjectsState = {
    directories: [],
    expanded: [],
    worktreeStatuses: { [key]: "in-review" },
  };
  state = addWorkspaceBoardKeys(state, [key, key]);
  expect(state.workspaceBoardKeys).toEqual([key]);
  state = removeWorkspaceBoardKeys(state, [key]);
  expect(state.workspaceBoardKeys).toBeUndefined();
  // Removing from board does not touch sidebar status.
  expect(state.worktreeStatuses).toEqual({ [key]: "in-review" });

  state = setWorkspaceBoardDisplay(state, { directoryPathDepth: 2, showHost: true, showSummary: true });
  expect(state.workspaceBoardDisplay).toEqual({ directoryPathDepth: 2, showHost: true, showSummary: true });
  state = setWorkspaceBoardDisplay(state, { directoryPathDepth: 0, showHost: false, showSummary: false });
  expect(state.workspaceBoardDisplay).toBeUndefined();

  state = setWorktreeInitialSummary(state, key, "Initial summary");
  state = setWorktreeInitialSummary(state, key, "Should not overwrite");
  expect(state.worktreeDetails?.[key]?.initialSummary).toBe("Initial summary");
  state = setWorktreeDetails(state, key, { title: "Alias" });
  expect(state.worktreeDetails?.[key]).toEqual({ title: "Alias", initialSummary: "Initial summary" });
});

it("immediately groups sessions carrying persisted worktree origin before git overview arrives", () => {
  const macHostKey = hostConnectionKey(mac([]).host);
  const created = at("wt-session", MOSHI, {
    worktree: { repo: REPO, path: MOSHI, branch: "moshi/1a2b3c4d", connectionKey: macHostKey, createdAt: 2_000 },
  });
  const base = deriveFolders([mac([created])], { directories: [] });
  const grouped = groupWorktrees(base, {}, {});
  expect(grouped[0].directories.map((dir) => dir.path)).toEqual([REPO]);
  const repoDir = grouped[0].directories[0];
  expect(repoDir.worktrees?.worktrees.map((item) => ({ path: item.entry.path, branch: item.entry.branch, sessions: item.sessions.map((s) => s.id) }))).toEqual([
    { path: REPO, branch: undefined, sessions: [] },
    { path: MOSHI, branch: "moshi/1a2b3c4d", sessions: ["wt-session"] },
  ]);

  // While only an older scan exists (checkedAt < createdAt), the provisional hint still applies.
  const olderScan: WorktreeOverview = {
    hostId: "mac",
    checkedAt: 1_000,
    directories: { [REPO]: { repo: REPO, worktree: REPO, top: true } },
    repos: [{ path: REPO, worktrees: [{ path: REPO, main: true, branch: "main", bare: false, locked: false, prunable: false, moshi: false }] }],
  };
  const beforeRescan = groupWorktrees(base, { mac: olderScan }, {});
  expect(beforeRescan[0].directories[0].worktrees?.worktrees.map((item) => item.entry.path)).toEqual([REPO, MOSHI]);

  // Once a fresh successful scan omits a deleted worktree, do not resurrect the removed checkout.
  const afterRemoval: WorktreeOverview = { ...olderScan, checkedAt: 3_000 };
  const removed = groupWorktrees(base, { mac: afterRemoval }, {});
  expect(removed[0].directories.map((dir) => dir.path)).toEqual([MOSHI]);
  expect(removed[0].directories[0].worktrees).toBeUndefined();

  // If the user later cd'd outside the worktree, the stale origin hint does not hijack the new directory.
  const movedWhere = { notes: { "wt-session": { cwd: "/tmp/elsewhere" } } };
  const movedBase = deriveFolders([mac([created])], { directories: [] }, [], {}, movedWhere);
  const moved = groupWorktrees(movedBase, {}, {}, {}, movedWhere);
  expect(moved[0].directories.map((dir) => dir.path)).toEqual(["/tmp/elsewhere"]);
  expect(moved[0].directories[0].worktrees).toBeUndefined();
});

it("resolves symlinked worktree aliases without creating duplicate rows and scopes saved origins to the SSH destination", () => {
  const realWt = "/mnt/data/worktrees/moshihub-1a2b3c4d";
  const macHostKey = hostConnectionKey(mac([]).host);
  const created = at("wt-session", MOSHI, {
    worktree: { repo: REPO, path: MOSHI, branch: "moshi/1a2b3c4d", connectionKey: macHostKey, createdAt: 5_000 },
  });
  const base = deriveFolders([mac([created])], { directories: [] });
  // Scan resolved the symlink path to the canonical checkout path: no duplicate provisional entry.
  const aliasOverview: WorktreeOverview = {
    hostId: "mac",
    checkedAt: 4_000,
    directories: {
      [REPO]: { repo: REPO, worktree: REPO, top: true },
      [MOSHI]: { repo: REPO, worktree: realWt, top: true },
    },
    repos: [{
      path: REPO,
      worktrees: [
        { path: REPO, main: true, branch: "main", bare: false, locked: false, prunable: false, moshi: false },
        { path: realWt, main: false, branch: "moshi/1a2b3c4d", bare: false, locked: false, prunable: false, moshi: true },
      ],
    }],
  };
  const aliased = groupWorktrees(base, { mac: aliasOverview }, {});
  expect(aliased[0].directories[0].worktrees?.worktrees.map((item) => item.entry.path)).toEqual([REPO, realWt]);

  // Editing the host's SSH destination invalidates saved origins from the previous machine.
  const editedHost: HostSnapshot = {
    ...mac([created]),
    host: { ...mac([created]).host, address: "other-box.internal" },
  };
  const editedBase = deriveFolders([editedHost], { directories: [] });
  const editedGrouped = groupWorktrees(editedBase, {}, {});
  expect(editedGrouped[0].directories.map((dir) => dir.path)).toEqual([MOSHI]);
  expect(editedGrouped[0].directories[0].worktrees).toBeUndefined();
});
