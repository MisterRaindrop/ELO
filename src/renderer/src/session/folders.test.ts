import { describe, expect, it } from "vitest";
import type { HostSnapshot, SessionRecord, SidebarProjectsState } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import type { WorktreeOverview } from "../../../shared/worktrees";
import { createFolder, deleteFolder, deriveFolders, directoryForListed, fileItem, freshFolderName, moveFolder, renameFolder, renameHostFolder, setCollapsed, togglePinned } from "./folders";

const session = (id: string, hostId: string): SessionRecord => ({ id, provider: "tmux", hostId, remoteSessionId: id, tmuxPane: id, displayName: id, runtimeState: "ready" });
const host = (id: string, sessions: SessionRecord[]): HostSnapshot => ({
  host: { id, displayName: `name-${id}`, address: id, sshPort: 22, username: "me", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" },
  runtimeState: "online",
  sessions,
});
const chat = (id: string, hostId: string): StructuredChatSummary => ({ id, hostId, agent: "claude", title: id, cwd: "/w", status: "idle", createdAt: "2026-11-01T00:00:00Z" } as StructuredChatSummary);
const base: SidebarProjectsState = { directories: [], expanded: [] };

describe("deriveFolders", () => {
  const hosts = [host("mac", [session("a", "mac"), session("b", "mac"), session("pane", "mac")]), host("lab", [session("c", "lab")])];

  it("lists the user's folders first, then one folder per machine with whatever is not filed", () => {
    const folders = deriveFolders(hosts, { folders: [{ id: "f", name: "Example Repo", items: ["c", "b", "chat:x", "gone"] }], hostFolderNames: { lab: "实验室" } }, [chat("x", "mac"), chat("y", "lab")]);
    expect(folders.map((folder) => [folder.key, folder.name, folder.sessions.map((item) => item.id), folder.chats.map((item) => item.id)])).toEqual([
      ["folder:f", "Example Repo", ["c", "b"], ["x"]],
      ["host:mac", "name-mac", ["a", "pane"], []],
      ["host:lab", "实验室", [], ["y"]],
    ]);
  });

  it("keeps a split tab's panes with their tab, wherever the tab is filed", () => {
    const folders = deriveFolders(hosts, { folders: [{ id: "f", name: "F", items: ["a", "pane"] }] }, [], { pane: "a" });
    expect(folders[0].sessions.map((item) => item.id)).toEqual(["a", "pane"]);
    expect(folders[1].sessions.map((item) => item.id)).toEqual(["b"]);
    // Filed on its own, a pane is ignored: it follows its tab.
    const unfiledTab = deriveFolders(hosts, { folders: [{ id: "f", name: "F", items: ["pane"] }] }, [], { pane: "a" });
    expect(unfiledTab[0].sessions).toEqual([]);
    expect(unfiledTab[1].sessions.map((item) => item.id)).toEqual(["a", "b", "pane"]);
  });
});

describe("a machine's directories", () => {
  const at = (id: string, cwd?: string): SessionRecord => ({ ...session(id, "mac"), ...(cwd ? { cwd } : {}) });
  const mac = (sessions: SessionRecord[]): HostSnapshot => ({ ...host("mac", sessions), host: { ...host("mac", []).host, username: "me" } });
  const shape = (folders: ReturnType<typeof deriveFolders>) => folders.at(-1)!.directories.map((directory) =>
    [directory.path, directory.pinned, directory.sessions.map((item) => item.id), directory.chats.map((item) => item.id)]);

  it("puts sessions in folders by directory: in the host's order, then kept ones nobody uses, then home, then unknown", () => {
    const hosts = [mac([at("home1", "/Users/me"), at("lost"), at("hub", "/w/moshihub"), at("cb", "/w/example-repo/src"), at("hub2", "/w/moshihub/")])];
    const folders = deriveFolders(hosts, { directories: [{ hostId: "mac", path: "/w/example-repo" }, { hostId: "mac", path: "/w/empty" }] }, [chat("x", "mac")]);
    expect(shape(folders)).toEqual([
      ["/w/moshihub", false, ["hub", "hub2"], []],
      ["/w/example-repo", true, ["cb"], []],
      ["/w", false, [], ["x"]],
      ["/w/empty", true, [], []],
      ["/Users/me", false, ["home1"], []],
      ["", false, ["lost"], []],
    ]);
  });

  it("asks the shell first, then the record, then what tmux found; keeps panes with their tab; leaves out filed sessions", () => {
    const hosts = [mac([at("tab", "/w/a"), at("pane", "/w/b"), at("filed", "/w/a"), at("moved", "/w/a")])];
    const folders = deriveFolders(hosts, { folders: [{ id: "f", name: "F", items: ["filed"] }] }, [], { pane: "tab" }, {
      notes: { moved: { cwd: "/w/c" } },
      found: { tab: "/w/ignored" },
    });
    expect(shape(folders)).toEqual([
      ["/w/a", false, ["tab", "pane"], []],
      ["/w/c", false, ["moved"], []],
    ]);
  });

  it("finds the folder of a session not in the Hub yet by where it works", () => {
    const folders = deriveFolders([mac([at("cb", "/w/example-repo")])], base);
    const machine = folders[0];
    expect(directoryForListed(machine, { cwd: "/w/example-repo/docs/" })?.path).toBe("/w/example-repo");
    expect(directoryForListed(machine, { cwd: "/w/example-repo2/docs" })).toBeUndefined();
    expect(directoryForListed(machine, {})).toBeUndefined();
  });

  it("finds the repository folder for a linked worktree and its known directory aliases", () => {
    const repo = "/w/example-repo";
    const worktree = "/linked/review";
    const alias = "/review";
    const machine = deriveFolders([mac([at("cb", repo)])], base)[0];
    const overview: WorktreeOverview = {
      hostId: "mac", checkedAt: 0, directories: { [alias]: { repo, worktree, top: true } },
      repos: [{ path: repo, worktrees: [{ path: worktree, main: false, bare: false, locked: false, prunable: false, moshi: true }] }],
    };
    expect(directoryForListed(machine, { cwd: `${worktree}/src` }, overview)?.path).toBe(repo);
    expect(directoryForListed(machine, { cwd: `${alias}/src` }, overview)?.path).toBe(repo);
    expect(directoryForListed(machine, { cwd: `${worktree}2/src` }, overview)).toBeUndefined();
  });

  it("keeps and lets go of a directory, and remembers folders folded by hand", () => {
    const kept = togglePinned(base, "mac", "/w/a");
    expect(kept.directories).toEqual([{ hostId: "mac", path: "/w/a" }]);
    expect(togglePinned(kept, "mac", "/w/a")).toEqual(base);
    const folded = setCollapsed(setCollapsed(base, "k1", true), "k2", true);
    expect(folded.collapsed).toEqual(["k1", "k2"]);
    expect(setCollapsed(setCollapsed(folded, "k1", false), "k2", false)).toEqual(base);
  });
});

describe("folder edits", () => {
  it("files an item before another, moves it between folders, and sends it back to its machine", () => {
    let state = createFolder(createFolder(base, "f1", "A"), "f2", "B");
    expect(state.expanded).toEqual(["folder:f1", "folder:f2"]);
    state = fileItem(state, "s1", "f1");
    state = fileItem(state, "s2", "f1", "s1");
    expect(state.folders?.[0].items).toEqual(["s2", "s1"]);
    state = fileItem(state, "s1", "f2");
    expect(state.folders?.map((folder) => folder.items)).toEqual([["s2"], ["s1"]]);
    state = fileItem(state, "s1");
    expect(state.folders?.map((folder) => folder.items)).toEqual([["s2"], []]);
  });

  it("names a new folder so it does not repeat, renames, reorders and deletes folders", () => {
    let state = createFolder(base, "f1", freshFolderName(base, "新文件夹"));
    state = createFolder(state, "f2", freshFolderName(state, "新文件夹"));
    expect(state.folders?.map((folder) => folder.name)).toEqual(["新文件夹", "新文件夹 2"]);
    state = renameFolder(state, "f2", "Moshi");
    state = moveFolder(state, "f2", "f1");
    expect(state.folders?.map((folder) => folder.name)).toEqual(["Moshi", "新文件夹"]);
    state = deleteFolder(fileItem(state, "s1", "f2"), "f2");
    expect(state.folders?.map((folder) => folder.id)).toEqual(["f1"]);
    expect(state.expanded).toEqual(["folder:f1"]);
    expect(deleteFolder(state, "f1")).toEqual(base);
  });

  it("hides removed empty directories and cleans worktreeGroups when a folder is deleted", () => {
    const withHidden: SidebarProjectsState = {
      directories: [{ hostId: "mac", path: "/w/hidden" }, { hostId: "mac", path: "/w/kept" }],
      expanded: [],
      hiddenProjects: [{ hostId: "mac", path: "/w/hidden" }],
      folders: [{ id: "g1", name: "Group", items: [] }],
      worktreeGroups: { "mac\u0000/w/kept": "g1" },
    };
    const folders = deriveFolders([host("mac", [])], withHidden);
    expect(folders[1].directories.map((d) => d.path)).toEqual(["/w/kept"]);
    const afterDelete = deleteFolder(withHidden, "g1");
    expect(afterDelete.worktreeGroups).toBeUndefined();
  });

  it("names a machine's folder, and the host's own name undoes it", () => {
    const lab = { id: "lab", displayName: "host-b" };
    const named = renameHostFolder(base, lab, "实验室");
    expect(named.hostFolderNames).toEqual({ lab: "实验室" });
    expect(renameHostFolder(named, lab, "host-b")).toEqual(base);
  });
});

it("keeps manual directory order independent of session order, appending new directories by the default ranking", () => {
  const a = { ...session("a", "mac"), cwd: "/a" };
  const b = { ...session("b", "mac"), cwd: "/b" };
  const c = { ...session("c", "mac"), cwd: "/c" };
  const a2 = { ...session("a2", "mac"), cwd: "/a" };
  const state: SidebarProjectsState = {
    ...base, directories: [{ hostId: "mac", path: "/empty" }],
    directoryOrders: { mac: ["/b", "/a", "/gone"] },
    sessionOrders: { "mac\0/a": ["chat:x", "session:a2", "session:a"] },
  };
  const chats = [{ ...chat("x", "mac"), cwd: "/a" }, { ...chat("new", "mac"), cwd: "/a" }];
  const derive = (items: SessionRecord[]) => deriveFolders([host("mac", items)], state, chats)[0].directories;
  const directories = derive([a, b, c, a2]);
  expect(directories.map((item) => item.path)).toEqual(["/b", "/a", "/c", "/empty"]);
  expect(directories[1].sessions.map((item) => item.id)).toEqual(["a2", "a"]);
  expect(directories[1].chats.map((item) => item.id)).toEqual(["x", "new"]);
  expect(derive([a2, c, b, a]).map((item) => item.path)).toEqual(["/b", "/a", "/c", "/empty"]);
});
