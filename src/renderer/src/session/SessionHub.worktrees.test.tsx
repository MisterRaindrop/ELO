// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { ipcChannels, type HostSnapshot, type SessionRecord, type SidebarProjectsState } from "../../../shared/contracts";
import { worktreeCleanupChannels, type WorktreeCleanupCandidate } from "../../../shared/worktree-cleanup";
import { worktreeChannels, type WorktreeOverview, type WorktreeOverviewInput } from "../../../shared/worktrees";
import { endSidebarWorktreeDrag, getActiveSidebarWorktreeDrag, WORKTREE_DRAG_MIME } from "../workspace-board/sidebar-drag-bridge";
import { projectKey } from "./projects";
import { SessionHub, type SessionHubProps } from "./SessionHub";
import { worktreeKey } from "./worktree-groups";

const REPO = "/srv/app";
const WT = "/root/.moshi/worktrees/app-1a2b3c4d";
const EXTERNAL = "/srv/codex-task/app-review";

const session = (id: string, cwd: string, extra: Partial<SessionRecord> = {}): SessionRecord => ({
  id, provider: "tmux", hostId: "host-1", remoteSessionId: id, tmuxPane: id, displayName: id, cwd, runtimeState: "idle", ...extra,
});

const host = (sessions: SessionRecord[]): HostSnapshot => ({
  host: {
    id: "host-1", displayName: "dev", address: "10.0.0.5", sshPort: 22, username: "root", authKind: "ssh-agent",
    preferredTransport: "ssh", createdAt: "2026-09-08T00:00:00.000Z", updatedAt: "2026-09-08T00:00:00.000Z",
  },
  runtimeState: "online",
  sessions,
});

const overview: WorktreeOverview = {
  hostId: "host-1",
  directories: { [REPO]: { repo: REPO, worktree: REPO }, [WT]: { repo: REPO, worktree: WT } },
  repos: [{
    path: REPO,
    worktrees: [
      { path: REPO, main: true, branch: "main", bare: false, locked: false, prunable: false, moshi: false, status: { dirty: true } },
      { path: WT, main: false, branch: "moshi/1a2b3c4d", bare: false, locked: false, prunable: false, moshi: true, status: { dirty: false, upstream: "origin/x", ahead: 2, behind: 0 } },
      { path: EXTERNAL, main: false, branch: "review", bare: false, locked: false, prunable: false, moshi: false },
    ],
  }],
  checkedAt: 1,
};

const candidate = (extra: Partial<WorktreeCleanupCandidate> = {}): WorktreeCleanupCandidate => ({
  id: "c1", token: "t1", hostId: "host-1", hostName: "dev", repo: REPO, repoName: "app", path: WT, realPath: WT, name: "app-1a2b3c4d",
  branch: "moshi/1a2b3c4d", head: "abcdef1", missing: false,
  git: {
    checked: true, clean: false, changes: 2, changeSamples: [{ xy: " M", path: "src/a.c" }, { xy: "??", path: "notes.txt" }],
    ahead: 2, behind: 0, unpushed: 2, ignoredFiles: { count: 0, samples: [], complete: true }, submodules: false, nested: [],
  },
  branchFate: "keep",
  running: { sessions: [{ id: "s-wt", kind: "tmux", name: "s-wt", agent: "claude", state: "working" }], tmux: [], stoppedChats: 0 },
  flags: ["dirty-files", "unpushed-commits"],
  fingerprint: "f",
  ...extra,
});

let stored: SidebarProjectsState;
let invoke: Mock<(channel: string, payload?: unknown) => Promise<unknown>>;

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  stored = { directories: [], expanded: ["host:host-1"] };
  invoke = vi.fn(async (channel: string, payload?: unknown): Promise<unknown> => {
    if (channel === worktreeChannels.overview) return overview;
    if (channel === worktreeCleanupChannels.inspect) return candidate();
    if (channel === worktreeCleanupChannels.remove) return { id: "c1", ok: true, endedSessions: ["s-wt"], branch: { name: "moshi/1a2b3c4d", outcome: "kept", reason: "有提交不在主分支或远程上" } };
    if (channel === worktreeChannels.settingsGet) return { hostId: "host-1", repo: REPO, sharedDirectories: ["node_modules"], setupScript: "pnpm install\n", machine: "m-a" };
    if (channel === worktreeChannels.settingsSave) return { ok: true, settings: payload };
    return undefined;
  });
});
afterEach(() => {
  endSidebarWorktreeDrag();
  cleanup();
  vi.unstubAllGlobals();
});

function hub(overrides: Partial<SessionHubProps> = {}, sessions = [session("s-main", REPO), session("s-wt", WT, { runtimeState: "working" })]): React.JSX.Element {
  return (
    <SessionHub
      hosts={[host(sessions)]} language="zh-CN" onSelectSession={vi.fn()} onMoveHost={vi.fn()} onDeleteSession={vi.fn()}
      onMoveSession={vi.fn()} onSyncHost={vi.fn()} onConnectHost={vi.fn()} onNewSession={vi.fn()}
      onSearch={vi.fn()} onOpenTasks={vi.fn()} onOpenAutomation={vi.fn()} onOpenPhone={vi.fn()} onOpenSettings={vi.fn()} onToggleBoard={vi.fn()}
      projects={stored} onProjectsChange={(next) => { stored = next; }}
      worktrees={{ invoke: invoke as never }}
      {...overrides}
    />
  );
}

const worktreeRow = (name: string): HTMLElement => {
  const row = [...document.querySelectorAll<HTMLElement>(".sidebar-worktree")].find((element) => element.querySelector(".sidebar-worktree__name")?.textContent === name);
  if (!row) throw new Error(`no worktree ${name}`);
  return row;
};
const sessionsIn = (element: HTMLElement): string[] => [...element.querySelectorAll(".sidebar-session__name")].map((item) => item.textContent ?? "");

describe("SessionHub worktrees", () => {
  it.each([
    { path: WT, name: "moshi/1a2b3c4d", sessionId: "s-wt", main: false },
    { path: REPO, name: "main", sessionId: "s-main", main: true },
  ])("toggles $name on the Workspace Board without changing its status or sessions", async ({ path, name, sessionId, main }) => {
    const key = worktreeKey("host-1", path);
    const otherKey = worktreeKey("host-1", EXTERNAL);
    const statuses = { [key]: "in_progress", [otherKey]: "review" };
    stored.workspaceBoardKeys = [otherKey];
    stored.worktreeStatuses = statuses;
    const onDeleteSession = vi.fn();
    const onSleepWorktrees = vi.fn();
    const props = { onDeleteSession, onSleepWorktrees };
    const { rerender } = render(hub(props));
    await screen.findByText(name);
    const openMenu = () => {
      fireEvent.contextMenu(worktreeRow(name).querySelector(".sidebar-folder__main")!);
      return within(screen.getByRole("menu", { name: "worktree 操作" }));
    };
    const before = stored;

    fireEvent.click(openMenu().getByRole("menuitem", { name: "加入工作区板" }));
    expect(stored).toEqual({ ...before, workspaceBoardKeys: [otherKey, key] });
    expect(stored.worktreeStatuses).toBe(statuses);

    if (main) stored = { ...stored, workspaceBoardKeys: [otherKey, projectKey("host-1", REPO)] };
    rerender(hub(props));
    const remove = openMenu().getByRole("menuitem", { name: "移出看板" });
    expect(remove).toHaveAttribute("title", "仅从看板移出，不影响侧栏与本地文件");
    fireEvent.click(remove);
    expect(stored).toEqual(before);
    expect(stored.worktreeStatuses).toBe(statuses);

    rerender(hub(props));
    expect(openMenu().getByRole("menuitem", { name: "加入工作区板" })).toBeInTheDocument();
    expect(sessionsIn(worktreeRow(name))).toEqual([sessionId]);
    expect(onDeleteSession).not.toHaveBeenCalled();
    expect(onSleepWorktrees).not.toHaveBeenCalled();
  });

  it("toggles a plain directory using the worktree key and removes its directory key too", () => {
    const path = "/srv/plain";
    const key = worktreeKey("host-1", path);
    const directoryKey = projectKey("host-1", path);
    const sessions = [session("s-plain", path)];
    const props = { worktrees: undefined };
    const { rerender } = render(hub(props, sessions));
    const openMenu = () => {
      fireEvent.click(screen.getByRole("button", { name: "目录操作: plain" }));
      return within(screen.getByRole("menu", { name: "目录操作" }));
    };
    const before = stored;

    fireEvent.click(openMenu().getByRole("menuitem", { name: "加入工作区板" }));
    expect(stored.workspaceBoardKeys).toEqual([key]);
    stored = { ...stored, workspaceBoardKeys: [key, directoryKey] };
    rerender(hub(props, sessions));
    fireEvent.click(openMenu().getByRole("menuitem", { name: "移出看板" }));
    expect(stored).toEqual(before);
    expect(screen.getByText("s-plain")).toBeInTheDocument();
  });

  it("publishes the board drag payload for a plain directory and still reorders directory rows", () => {
    const path = "/srv/plain";
    const peerPath = "/srv/peer";
    const directoryKey = projectKey("host-1", path);
    const key = worktreeKey("host-1", path);
    stored.directoryOrders = { "host-1": [path, peerPath] };
    render(hub({ boardOpen: true, worktrees: undefined }, [session("s-plain", path), session("s-peer", peerPath)]));
    const source = screen.getByRole("region", { name: "plain" }).querySelector<HTMLElement>(".sidebar-folder__row")!;
    const target = screen.getByRole("region", { name: "peer" }).querySelector<HTMLElement>(".sidebar-folder__row")!;
    const dataTransfer = { setData: vi.fn(), effectAllowed: "none", dropEffect: "none" };

    expect(source).toHaveAttribute("draggable", "true");
    fireEvent.dragStart(source, { dataTransfer });
    expect(dataTransfer.setData).toHaveBeenCalledWith("text/plain", directoryKey);
    expect(dataTransfer.setData).toHaveBeenCalledWith(WORKTREE_DRAG_MIME, JSON.stringify([key]));
    expect(getActiveSidebarWorktreeDrag()).toEqual({ keys: [key], repoKey: directoryKey });
    fireEvent.dragEnd(source, { dataTransfer });
    expect(getActiveSidebarWorktreeDrag()).toBeNull();

    fireEvent.dragStart(source, { dataTransfer });
    const drop = new MouseEvent("drop", { bubbles: true, cancelable: true, clientY: 25 });
    Object.defineProperty(drop, "dataTransfer", { value: dataTransfer });
    fireEvent(target, drop);
    expect(stored.directoryOrders?.["host-1"]).toEqual([peerPath, path]);
    expect(getActiveSidebarWorktreeDrag()).toBeNull();
    expect(stored.workspaceBoardKeys).toBeUndefined();
  });

  it("carries canonical workspace keys from a symlinked repo folder and a chat filed under a user folder", () => {
    const alias = "/links/project-alias";
    stored.directories = [{ hostId: "host-1", path: alias }];
    stored.folders = [{ id: "filed", name: "Filed", items: ["chat:linked"] }];
    stored.expanded.push("folder:filed");
    const answer: WorktreeOverview = { ...overview, directories: { ...overview.directories, [alias]: { repo: REPO, worktree: REPO, top: true } } };
    const chat = { id: "linked", hostId: "host-1", cwd: `${WT}/sub`, agent: "codex" as const, title: "Filed chat", status: "idle" as const, createdAt: "2026-11-20T00:00:00Z" };
    render(hub({
      boardOpen: true,
      worktreeState: { overviews: { "host-1": answer }, refresh: vi.fn(), receive: vi.fn() },
      chats: { list: [chat], onSelect: vi.fn(), onEnd: vi.fn(), onDelete: vi.fn() },
    }, [session("main", alias)]));
    const folder = screen.getByRole("region", { name: "project-alias" }).querySelector(".sidebar-folder__row")!;
    const transfer = { setData: vi.fn() };
    fireEvent.dragStart(folder, { dataTransfer: transfer });
    expect(transfer.setData).toHaveBeenCalledWith(WORKTREE_DRAG_MIME, JSON.stringify([worktreeKey("host-1", REPO)]));
    fireEvent.dragEnd(folder, { dataTransfer: transfer });

    const filedRow = screen.getByText("Filed chat").closest(".sidebar-session-shell")!;
    fireEvent.dragStart(filedRow, { dataTransfer: transfer });
    expect(transfer.setData).toHaveBeenCalledWith(WORKTREE_DRAG_MIME, JSON.stringify([worktreeKey("host-1", WT)]));
    fireEvent.dragEnd(filedRow, { dataTransfer: transfer });
    expect(getActiveSidebarWorktreeDrag()).toBeNull();
  });

  it("keeps a pinned directory visible as a linked worktree and omits the empty prunable Moshi checkout", async () => {
    stored.directories = [{ hostId: "host-1", path: EXTERNAL }];
    const repo = overview.repos[0];
    const answer: WorktreeOverview = {
      ...overview,
      repos: [{ ...repo, worktrees: repo.worktrees.map((entry) => entry.path === WT ? { ...entry, prunable: true } : entry) }],
    };
    invoke.mockImplementation(async (channel) => channel === worktreeChannels.overview ? answer : undefined);
    render(hub({}, [session("s-main", REPO)]));
    await waitFor(() => {
      expect(worktreeRow("review").closest(".sidebar-directory")?.querySelector(".sidebar-directory__name")).toHaveTextContent("app");
    });
    expect(screen.queryByText("moshi/1a2b3c4d")).toBeNull();
    expect(screen.queryByText("app-review")).toBeNull();
  });

  it.each([EXTERNAL, `${EXTERNAL}/src`, "/links/review/src"])("hides the linked worktree and clears its directory pin at %s", async (path) => {
    const retained = [{ hostId: "host-1", path: `${EXTERNAL}2` }, { hostId: "host-2", path: path }];
    stored.directories = [{ hostId: "host-1", path }, ...retained];
    const answer: WorktreeOverview = {
      ...overview,
      directories: { ...overview.directories, "/links/review/src": { repo: REPO, worktree: EXTERNAL } },
    };
    invoke.mockImplementation(async (channel) => channel === worktreeChannels.overview ? answer : undefined);
    const { rerender } = render(hub());
    await screen.findByText("review");
    fireEvent.contextMenu(worktreeRow("review").querySelector(".sidebar-folder__main")!);
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "隐藏" }));
    expect(stored.directories).toEqual(retained);

    rerender(hub());
    expect(screen.queryByText("review")).toBeNull();
    expect(screen.getByRole("button", { name: "1 个隐藏的 worktree" })).toBeInTheDocument();
  });

  it.each([false, true])("unpins directories from a Moshi checkout's menu with an explicit worktree pin set to %s", async (explicitPin) => {
    stored.directories = [{ hostId: "host-1", path: WT }, { hostId: "host-1", path: `${WT}/src` }];
    if (explicitPin) stored.pinnedWorktrees = [{ hostId: "host-1", path: WT }];
    const { rerender } = render(hub());
    await screen.findByText("moshi/1a2b3c4d");
    fireEvent.contextMenu(worktreeRow("moshi/1a2b3c4d").querySelector(".sidebar-folder__main")!);
    const menu = screen.getByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: "隐藏" })).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "取消固定" }));
    expect(stored.directories).toEqual([]);
    expect(stored.pinnedWorktrees).toBeUndefined();

    rerender(hub());
    fireEvent.contextMenu(worktreeRow("moshi/1a2b3c4d").querySelector(".sidebar-folder__main")!);
    expect(within(screen.getByRole("menu")).getByRole("menuitem", { name: "固定" })).toBeInTheDocument();
  });

  it("shows an unattached session in its linked worktree's repository folder", async () => {
    const listHostSessions = vi.fn().mockResolvedValue([
      { name: "external-terminal", backend: "moshi", terminalId: "d0123456789", cwd: `${EXTERNAL}/src`, windows: 1, attachedClients: 0 },
    ]);
    render(hub({ listHostSessions, onAttachSession: vi.fn() }));
    await waitFor(() => {
      const row = screen.getByText("external-terminal");
      expect(row.closest(".sidebar-directory")?.querySelector(".sidebar-directory__name")).toHaveTextContent("app");
    });
  });

  it("drops cached worktrees and polls again when the same host ID points to a different SSH address", async () => {
    const machine = host([session("s-main", REPO)]);
    const { rerender } = render(hub({ hosts: [machine] }));
    await screen.findByText("moshi/1a2b3c4d");
    invoke.mockImplementation(async (channel) => channel === worktreeChannels.overview
      ? { hostId: machine.host.id, directories: {}, repos: [], checkedAt: 2 } : undefined);
    rerender(hub({ hosts: [{ ...machine, host: { ...machine.host, address: "10.0.0.6" } }] }));
    expect(screen.queryByText("moshi/1a2b3c4d")).toBeNull();
    await waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === worktreeChannels.overview)).toHaveLength(2));
  });

  it("polls each visible host independently and keeps updating the board when the sidebar folds", async () => {
    vi.useFakeTimers();
    try {
      const first = host([session("s-main", REPO)]);
      const second = host([session("s-two", "/srv/other", { hostId: "host-2" })]);
      second.host = { ...second.host, id: "host-2", displayName: "other" };
      stored = { directories: [], expanded: [], sidebarViewSettings: { groupBy: "none" } };
      const listHostSessions = vi.fn(async () => []);
      const props = { listHostSessions, onAttachSession: vi.fn(async () => undefined) };
      const queriedHosts = () => invoke.mock.calls.filter(([channel]) => channel === worktreeChannels.overview)
        .map(([, input]) => (input as WorktreeOverviewInput).hostId);
      const { rerender } = render(hub({ ...props, hosts: [first, second] }));
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      const replacementInvoke = (channel: string, payload?: unknown) => invoke(channel, payload);
      rerender(hub({ ...props, hosts: [first, second], worktrees: { invoke: replacementInvoke as never } }));
      await act(async () => { await vi.advanceTimersByTimeAsync(101); });
      expect(queriedHosts()).toEqual(["host-1", "host-2"]);
      expect(listHostSessions).not.toHaveBeenCalled();

      const moved = { ...first, sessions: [session("s-main", "/srv/moved")] };
      rerender(hub({ ...props, hosts: [moved, second] }));
      await act(async () => { await vi.advanceTimersByTimeAsync(301); });
      expect(queriedHosts()).toEqual(["host-1", "host-2", "host-1"]);

      fireEvent.click(screen.getByRole("button", { name: "项目" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(queriedHosts()).toHaveLength(3);
      rerender(hub({ ...props, hosts: [moved, second], boardOpen: true }));
      await act(async () => { await vi.advanceTimersByTimeAsync(301); });
      expect(queriedHosts()).toEqual(["host-1", "host-2", "host-1", "host-1", "host-2"]);
      expect(listHostSessions).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses checkout rows for subdirectory counts, visibility, collapse state, new sessions and deletion", async () => {
    const sessions = [session("main-src", `${REPO}/src/`), session("main-docs", `${REPO}/docs`), session("wt-pkg", `${WT}/pkg`), session("review-pkg", `${EXTERNAL}/pkg`)];
    stored.directories = [{ hostId: "host-1", path: `${WT}/pkg` }];
    const answer: WorktreeOverview = { ...overview, directories: {
      [`${REPO}/src`]: { repo: REPO, worktree: REPO },
      [`${REPO}/docs`]: { repo: REPO, worktree: REPO },
      [`${WT}/pkg`]: { repo: REPO, worktree: WT },
      [`${EXTERNAL}/pkg`]: { repo: REPO, worktree: EXTERNAL },
    } };
    invoke.mockImplementation(async (channel: string) => channel === worktreeChannels.overview ? answer
      : channel === worktreeCleanupChannels.inspect ? candidate({ running: { sessions: [{ id: "wt-pkg", kind: "tmux", name: "wt-pkg" }], tmux: [], stoppedChats: 0 } }) : undefined);
    const onNewSession = vi.fn();
    const props = { onNewSession, terminalNotes: { "wt-pkg": { cwd: `${WT}/pkg` } } };
    const { rerender } = render(hub(props, sessions));
    await screen.findByText("moshi/1a2b3c4d");
    expect([...document.querySelectorAll(".sidebar-directory__name")].map((element) => element.textContent)).toEqual(["app"]);
    expect(sessionsIn(worktreeRow("main"))).toEqual(["main-src", "main-docs"]);
    expect(worktreeRow("main").querySelector(".sidebar-folder__count")).toHaveTextContent("2");
    expect(sessionsIn(worktreeRow("moshi/1a2b3c4d"))).toEqual(["wt-pkg"]);
    expect(sessionsIn(worktreeRow("review"))).toEqual(["review-pkg"]);
    expect(screen.queryByRole("button", { name: "1 个隐藏的 worktree" })).toBeNull();

    fireEvent.click(worktreeRow("main").querySelector(".sidebar-folder__main")!);
    expect(stored.collapsed).toContain(`host-1\u0000${REPO}\u0000worktree`);
    rerender(hub(props, [...sessions, session("main-lib", `${REPO}/src/lib`)]));
    expect(sessionsIn(worktreeRow("main"))).toEqual([]);
    expect(worktreeRow("main").querySelector(".sidebar-folder__count")).toHaveTextContent("3");
    fireEvent.click(worktreeRow("main").querySelector(".sidebar-folder__main")!);
    rerender(hub(props, [...sessions, session("main-lib", `${REPO}/src/lib`)]));
    expect(sessionsIn(worktreeRow("main"))).toEqual(["main-src", "main-docs", "main-lib"]);
    fireEvent.click(within(worktreeRow("main")).getByRole("button", { name: "在这里新建会话: main" }));
    expect(onNewSession).toHaveBeenLastCalledWith({ hostId: "host-1", directory: REPO, fromWorktree: true });
    fireEvent.click(within(worktreeRow("moshi/1a2b3c4d")).getByRole("button", { name: "在这里新建会话: moshi/1a2b3c4d" }));
    expect(onNewSession).toHaveBeenLastCalledWith({ hostId: "host-1", directory: WT, fromWorktree: true });
    fireEvent.click(within(worktreeRow("moshi/1a2b3c4d")).getByRole("button", { name: "worktree 操作: moshi/1a2b3c4d" }));
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "删除工作树" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("会话：wt-pkg")).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith(worktreeCleanupChannels.inspect, { hostId: "host-1", repo: REPO, path: WT, sessionCwds: { "wt-pkg": `${WT}/pkg` } });
  });

  it("asks the open machine for its worktrees and puts them under the repository's folder, each over its sessions", async () => {
    render(hub());
    await screen.findByText("moshi/1a2b3c4d");
    expect(invoke).toHaveBeenCalledWith(worktreeChannels.overview, { hostId: "host-1", directories: [WT, REPO].sort(), shown: [] });
    // One folder for the repository, named after the main checkout; the worktree's own folder is gone.
    expect([...document.querySelectorAll(".sidebar-directory__name")].map((element) => element.textContent)).toEqual(["app"]);
    const main = worktreeRow("main");
    expect(within(main).getByText("主 checkout")).toBeInTheDocument();
    expect(within(main).getByRole("img", { name: "有未提交的改动" })).toBeInTheDocument();
    expect(sessionsIn(main)).toEqual(["s-main"]);
    const moshi = worktreeRow("moshi/1a2b3c4d");
    expect(within(moshi).getByText("↑2")).toBeInTheDocument();
    expect(within(moshi).queryByRole("img", { name: "有未提交的改动" })).toBeNull();
    expect(sessionsIn(moshi)).toEqual(["s-wt"]);
    // Folded like a directory folder, the fold kept; folded, it shows the most urgent state inside.
    expect(moshi.querySelector(".sidebar-worktree__state")).toBeNull();
    fireEvent.click(moshi.querySelector(".sidebar-folder__main")!);
    expect(stored.collapsed).toEqual([`host-1\u0000${WT}\u0000worktree`]);
  });

  it("shows a folded worktree's most urgent state on its row", async () => {
    stored = { directories: [], expanded: ["host:host-1"], collapsed: [`host-1\u0000${WT}\u0000worktree`] };
    render(hub({}, [session("s-main", REPO), session("s-wt", WT, { runtimeState: "working" }), session("s-ask", WT, { runtimeState: "waiting", attentionType: "permission" })]));
    await screen.findByText("moshi/1a2b3c4d");
    // A session waiting for the user opens the folded row; the user folds it again.
    const moshi = worktreeRow("moshi/1a2b3c4d");
    expect(sessionsIn(moshi)).toEqual(["s-wt", "s-ask"]);
    fireEvent.click(moshi.querySelector(".sidebar-folder__main")!);
    expect(sessionsIn(worktreeRow("moshi/1a2b3c4d"))).toEqual([]);
    expect(within(worktreeRow("moshi/1a2b3c4d")).getByText("等你")).toHaveClass("sidebar-worktree__state");
    expect(within(worktreeRow("moshi/1a2b3c4d")).getByText("2")).toHaveClass("sidebar-folder__count");
  });

  it("keeps worktrees made elsewhere in a hidden list until the user shows one", async () => {
    const { rerender } = render(hub());
    const toggle = await screen.findByRole("button", { name: "1 个隐藏的 worktree" });
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "显示 review" }));
    expect(stored.shownWorktrees).toEqual([{ hostId: "host-1", path: EXTERNAL }]);
    rerender(hub());
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(worktreeChannels.overview, expect.objectContaining({ shown: [EXTERNAL] })));
    // Shown by the user, it can be hidden again from its menu.
    fireEvent.click(within(worktreeRow("review")).getByRole("button", { name: "worktree 操作: review" }));
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "隐藏" }));
    expect(stored.shownWorktrees).toBeUndefined();
  });

  it("offers Orca-style worktree context menu with disabled delete on main checkout, copy submenu, and remove project", async () => {
    const onNewSession = vi.fn();
    render(hub({ onNewSession }));
    await screen.findByText("moshi/1a2b3c4d");
    const open = (name: string): HTMLElement => {
      fireEvent.click(within(worktreeRow(name)).getByRole("button", { name: `worktree 操作: ${name}` }));
      return screen.getByRole("menu", { name: "worktree 操作" });
    };
    const mainMenu = open("main");
    expect(within(mainMenu).getByRole("menuitem", { name: "删除工作树" })).toBeDisabled();
    expect(within(mainMenu).getByRole("menuitem", { name: "从 ELO 中移除项目" })).toBeEnabled();
    expect(within(mainMenu).queryByRole("menuitem", { name: "隐藏" })).toBeNull();

    // Open Copy cascading submenu and copy path.
    fireEvent.click(within(mainMenu).getByRole("menuitem", { name: "复制" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "复制" })).getByRole("menuitem", { name: "复制路径" }));
    expect(invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: REPO });

    // Open Copy cascading submenu on linked worktree and copy branch.
    const wtMenu = open("moshi/1a2b3c4d");
    expect(within(wtMenu).getByRole("menuitem", { name: "删除工作树" })).toBeEnabled();
    expect(within(wtMenu).queryByRole("menuitem", { name: "从 ELO 中移除项目" })).toBeNull();
    fireEvent.click(within(wtMenu).getByRole("menuitem", { name: "复制" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "复制" })).getByRole("menuitem", { name: "复制分支名" }));
    expect(invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: "moshi/1a2b3c4d" });

    // The row's + starts a new session directly in that worktree.
    fireEvent.click(within(worktreeRow("main")).getByRole("button", { name: "在这里新建会话: main" }));
    expect(onNewSession).toHaveBeenLastCalledWith({ hostId: "host-1", directory: REPO, fromWorktree: true });
  });

  it("confirms a delete with what would be lost, ends the sessions in it, and says when git kept the branch", async () => {
    const { rerender } = render(hub());
    await screen.findByText("moshi/1a2b3c4d");
    fireEvent.click(within(worktreeRow("moshi/1a2b3c4d")).getByRole("button", { name: "worktree 操作: moshi/1a2b3c4d" }));
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "删除工作树" }));
    const dialog = await screen.findByRole("dialog", { name: "删除 worktree「moshi/1a2b3c4d」？" });
    rerender(hub({ sidebarVisible: false }));
    expect(screen.getByRole("dialog", { name: "删除 worktree「moshi/1a2b3c4d」？" })).toBe(dialog);
    rerender(hub());
    await within(dialog).findByText("删除后会丢失：");
    expect(invoke).toHaveBeenCalledWith(worktreeCleanupChannels.inspect, { hostId: "host-1", repo: REPO, path: WT, sessionCwds: {} });
    expect(within(dialog).getByText("2 个未提交的更改会丢失：src/a.c, notes.txt")).toBeInTheDocument();
    expect(within(dialog).getByText("2 个提交不在任何远程上（分支会保留，提交不会丢）")).toBeInTheDocument();
    expect(within(dialog).getByText("会话：s-wt（Claude 工作中）")).toBeInTheDocument();
    expect(within(dialog).getByText("分支 moshi/1a2b3c4d 会保留（有提交不在主分支或远程上）")).toBeInTheDocument();
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "删除 worktree" })); });
    expect(invoke).toHaveBeenCalledWith(worktreeCleanupChannels.remove, { id: "c1", token: "t1", acknowledged: true, endSessions: true, deleteBranch: true, hostId: "host-1", sessionCwds: {} });
    expect(await within(dialog).findByText("worktree 已删除。")).toBeInTheDocument();
    expect(within(dialog).getByText(/分支 moshi\/1a2b3c4d 保留了：有提交不在主分支或远程上/u)).toBeInTheDocument();
    // The sidebar reads the host again at once.
    expect(invoke).toHaveBeenLastCalledWith(worktreeChannels.overview, expect.objectContaining({ force: true }));
    fireEvent.click(within(dialog).getByRole("button", { name: "好" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not offer to delete a worktree that cannot be deleted from here", async () => {
    invoke.mockImplementation(async (channel: string) => channel === worktreeChannels.overview ? overview
      : channel === worktreeCleanupChannels.inspect ? candidate({ flags: ["locked"], lockedReason: "keep me" }) : undefined);
    render(hub());
    await screen.findByText("moshi/1a2b3c4d");
    fireEvent.click(within(worktreeRow("moshi/1a2b3c4d")).getByRole("button", { name: "worktree 操作: moshi/1a2b3c4d" }));
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "删除工作树" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("已被 git 锁定（keep me）")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "删除 worktree" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "关闭" })).toBeInTheDocument();
  });

  it("edits the repository's shared directories and setup script from a worktree's or the repository folder's menu", async () => {
    render(hub());
    await screen.findByText("moshi/1a2b3c4d");
    fireEvent.click(screen.getByRole("button", { name: "目录操作: app" }));
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "worktree 设置…" }));
    const dialog = await screen.findByRole("dialog", { name: "「app」的 worktree 设置" });
    const shared = await within(dialog).findByRole("textbox", { name: /共享目录/u });
    expect(shared).toHaveValue("node_modules");
    expect(within(dialog).getByRole("textbox", { name: /设置脚本/u })).toHaveValue("pnpm install\n");
    fireEvent.change(shared, { target: { value: "node_modules\n.venv\n../escape" } });
    expect(within(dialog).getByText("这些行不是仓库里的相对路径，不会保存：../escape")).toBeInTheDocument();
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "保存" })); });
    expect(invoke).toHaveBeenCalledWith(worktreeChannels.settingsSave, { hostId: "host-1", repo: REPO, machine: "m-a", sharedDirectories: ["node_modules", ".venv", "../escape"], setupScript: "pnpm install\n" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("marks settings saved for another machine behind the host until they are saved again", async () => {
    invoke.mockImplementation(async (channel: string, payload?: unknown) => channel === worktreeChannels.overview ? overview
      : channel === worktreeChannels.settingsGet ? { hostId: "host-1", repo: REPO, sharedDirectories: [], setupScript: "make", needsConfirmation: true, machine: "m-b" }
        : channel === worktreeChannels.settingsSave ? { ok: true, settings: payload } : undefined);
    render(hub());
    await screen.findByText("moshi/1a2b3c4d");
    fireEvent.click(screen.getByRole("button", { name: "目录操作: app" }));
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "worktree 设置…" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("地址、端口或用户名");
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "确认并保存" })); });
    expect(invoke).toHaveBeenCalledWith(worktreeChannels.settingsSave, { hostId: "host-1", repo: REPO, machine: "m-b", sharedDirectories: [], setupScript: "make" });
  });

  it("keeps the settings dialog open with the current machine's settings when the host changed after it was opened", async () => {
    let saves = 0;
    invoke.mockImplementation(async (channel: string, payload?: unknown) => {
      if (channel === worktreeChannels.overview) return overview;
      if (channel === worktreeChannels.settingsGet) return { hostId: "host-1", repo: REPO, sharedDirectories: [], setupScript: "make", machine: "m-a" };
      if (channel === worktreeChannels.settingsSave) {
        saves += 1;
        return saves === 1
          ? { ok: false, machineChanged: true, settings: { hostId: "host-1", repo: REPO, sharedDirectories: ["vendor"], setupScript: "make", needsConfirmation: true, machine: "m-b" } }
          : { ok: true, settings: payload };
      }
      return undefined;
    });
    render(hub());
    await screen.findByText("moshi/1a2b3c4d");
    fireEvent.click(screen.getByRole("button", { name: "目录操作: app" }));
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "worktree 设置…" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("textbox", { name: /设置脚本/u });
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "保存" })); });
    expect(invoke).toHaveBeenLastCalledWith(worktreeChannels.settingsSave, expect.objectContaining({ machine: "m-a" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("这台主机连到的机器变了，刚才没有保存");
    expect(within(dialog).getByRole("textbox", { name: /共享目录/u })).toHaveValue("vendor");
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "确认并保存" })); });
    expect(invoke).toHaveBeenLastCalledWith(worktreeChannels.settingsSave, expect.objectContaining({ machine: "m-b", sharedDirectories: ["vendor"] }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("leaves a repository with only its main checkout as a plain folder", async () => {
    invoke.mockImplementation(async (channel: string) => channel === worktreeChannels.overview
      ? { ...overview, repos: [{ path: REPO, worktrees: [overview.repos[0].worktrees[0]] }] } : undefined);
    render(hub({}, [session("s-main", REPO)]));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(worktreeChannels.overview, expect.anything()));
    expect(document.querySelector(".sidebar-worktree")).toBeNull();
    expect(sessionsIn(document.querySelector<HTMLElement>(".sidebar-directory")!)).toEqual(["s-main"]);
  });

  it("offers repository settings and starts at the checkout when only its main subdirectory has sessions", async () => {
    invoke.mockImplementation(async (channel: string) => channel === worktreeChannels.overview
      ? { ...overview, directories: { [`${REPO}/src`]: { repo: REPO, worktree: REPO } }, repos: [{ path: REPO, worktrees: [overview.repos[0].worktrees[0]] }] } : undefined);
    const onNewSession = vi.fn();
    render(hub({ onNewSession }, [session("src", `${REPO}/src`)]));
    const menu = await screen.findByRole("button", { name: "目录操作: app" });
    fireEvent.click(menu);
    expect(within(screen.getByRole("menu")).getByRole("menuitem", { name: "worktree 设置…" })).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "在这里新建会话" }));
    expect(onNewSession).toHaveBeenCalledWith({ hostId: "host-1", directory: REPO });
  });

  it("toggles per-project launch mode directly from the repository folder menu and inside worktree settings", async () => {
    let savedLaunchMode: "worktree" | "direct" | undefined;
    invoke.mockImplementation(async (channel: string, payload?: any): Promise<unknown> => {
      if (channel === worktreeChannels.overview) return overview;
      if (channel === worktreeChannels.settingsGet) {
        return {
          hostId: "host-1", repo: REPO, sharedDirectories: ["node_modules"], setupScript: "pnpm install\n", machine: "m-a",
          ...(savedLaunchMode ? { launchMode: savedLaunchMode } : {}),
        };
      }
      if (channel === worktreeChannels.settingsSave) {
        savedLaunchMode = payload?.launchMode;
        return {
          ok: true,
          settings: {
            hostId: "host-1", repo: REPO, sharedDirectories: payload.sharedDirectories, setupScript: payload.setupScript, machine: "m-a",
            ...(savedLaunchMode ? { launchMode: savedLaunchMode } : {}),
          },
        };
      }
      return undefined;
    });

    render(hub({ worktreeDrivenMode: false }));
    await screen.findByText("moshi/1a2b3c4d");

    fireEvent.click(screen.getByRole("button", { name: "目录操作: app" }));
    const menu = screen.getByRole("menu", { name: "目录操作" });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(worktreeChannels.settingsGet, { hostId: "host-1", repo: REPO }));
    expect(within(menu).getByRole("menuitemradio", { name: "通过 Worktree 启动" })).toHaveAttribute("aria-checked", "false");
    expect(within(menu).getByRole("menuitemradio", { name: "不通过 Worktree 启动" })).toHaveAttribute("aria-checked", "true");
    expect(within(menu).queryByRole("menuitem", { name: /恢复跟随全局/u })).toBeNull();

    // Quick toggle to worktree preserves sharedDirectories, setupScript and machine.
    await act(async () => {
      fireEvent.click(within(menu).getByRole("menuitemradio", { name: "通过 Worktree 启动" }));
    });
    expect(invoke).toHaveBeenCalledWith(worktreeChannels.settingsSave, {
      hostId: "host-1", repo: REPO, machine: "m-a", sharedDirectories: ["node_modules"], setupScript: "pnpm install\n", launchMode: "worktree",
    });

    // Reopening shows the project override checked and offers resetting back to global default.
    fireEvent.click(screen.getByRole("button", { name: "目录操作: app" }));
    const reopened = screen.getByRole("menu", { name: "目录操作" });
    expect(within(reopened).getByRole("menuitemradio", { name: "通过 Worktree 启动" })).toHaveAttribute("aria-checked", "true");
    expect(within(reopened).getByRole("menuitem", { name: "恢复跟随全局（当前目录）" })).toBeInTheDocument();

    // Opening WorktreeSettingsDialog reflects the saved launchMode and can switch to direct.
    fireEvent.click(within(reopened).getByRole("menuitem", { name: "worktree 设置…" }));
    const dialog = await screen.findByRole("dialog", { name: "「app」的 worktree 设置" });
    const select = await within(dialog).findByRole("combobox", { name: /启动方式/u });
    expect(select).toHaveValue("worktree");
    fireEvent.change(select, { target: { value: "direct" } });
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "保存" })); });
    expect(invoke).toHaveBeenLastCalledWith(worktreeChannels.settingsSave, {
      hostId: "host-1", repo: REPO, machine: "m-a", sharedDirectories: ["node_modules"], setupScript: "pnpm install\n", launchMode: "direct",
    });

    // Resetting back to global default from the menu omits launchMode.
    fireEvent.click(screen.getByRole("button", { name: "目录操作: app" }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "恢复跟随全局（当前目录）" }));
    });
    expect(invoke).toHaveBeenLastCalledWith(worktreeChannels.settingsSave, {
      hostId: "host-1", repo: REPO, machine: "m-a", sharedDirectories: ["node_modules"], setupScript: "pnpm install\n",
    });
  });

  it("clamps a tall repository context menu inside the viewport when opened near the bottom", async () => {
    const previousHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 420 });
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("sidebar-menu--context")) {
        return { left: 20, top: 360, right: 240, bottom: 700, width: 220, height: 340, x: 20, y: 360, toJSON: () => ({}) } as DOMRect;
      }
      return { left: 20, top: 380, right: 44, bottom: 404, width: 24, height: 24, x: 20, y: 380, toJSON: () => ({}) } as DOMRect;
    });
    try {
      render(hub({ worktreeDrivenMode: false }));
      await screen.findByText("moshi/1a2b3c4d");
      fireEvent.click(screen.getByRole("button", { name: "目录操作: app" }));
      const menu = screen.getByRole("menu", { name: "目录操作" });
      await waitFor(() => {
        const top = Number.parseFloat(menu.style.top);
        expect(top).toBeLessThanOrEqual(420 - 340 - 8);
        expect(top).toBeGreaterThanOrEqual(8);
      });
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, "innerHeight", { configurable: true, value: previousHeight });
    }
  });

  it("ignores an unconfirmed repository launchMode override in the sidebar menu until confirmed", async () => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === worktreeChannels.overview) return overview;
      if (channel === worktreeChannels.settingsGet) {
        return { hostId: "host-1", repo: REPO, sharedDirectories: [], launchMode: "worktree", needsConfirmation: true, machine: "m-b" };
      }
      return undefined;
    });
    render(hub({ worktreeDrivenMode: false }));
    await screen.findByText("moshi/1a2b3c4d");
    fireEvent.click(screen.getByRole("button", { name: "目录操作: app" }));
    const menu = screen.getByRole("menu", { name: "目录操作" });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(worktreeChannels.settingsGet, { hostId: "host-1", repo: REPO }));
    expect(within(menu).getByRole("menuitemradio", { name: "通过 Worktree 启动" })).toHaveAttribute("aria-checked", "false");
    expect(within(menu).getByRole("menuitemradio", { name: "不通过 Worktree 启动" })).toHaveAttribute("aria-checked", "true");
    expect(within(menu).queryByRole("menuitem", { name: /恢复跟随全局/u })).toBeNull();
  });

  it("supports sleep/wake, mark unread/read, mute, pin, workflow status, details editing, bot handoff, lineage tree, and project groups", async () => {
    const onSleepWorktrees = vi.fn();
    const onHandToBot = vi.fn();
    const onRemoveProject = vi.fn();
    const onAcknowledgeSession = vi.fn();
    const onNewSession = vi.fn();
    const localHostSnapshot: HostSnapshot = {
      ...host([session("s-main", REPO), session("s-wt", WT, { runtimeState: "working" })]),
      host: { ...host([]).host, address: "localhost", username: "me" },
    };
    const renderHub = (extra: Partial<SessionHubProps> = {}) => hub({
      hosts: [localHostSnapshot],
      localUser: "me",
      onSleepWorktrees,
      onHandToBot,
      onRemoveProject,
      onAcknowledgeSession,
      onNewSession,
      ...extra,
    });
    const { rerender } = render(renderHub());
    await screen.findByText("moshi/1a2b3c4d");

    const openWtMenu = (name: string): HTMLElement => {
      fireEvent.click(within(worktreeRow(name)).getByRole("button", { name: `worktree 操作: ${name}` }));
      return screen.getByRole("menu", { name: "worktree 操作" });
    };

    // 1. Sleep & Wake
    fireEvent.click(within(openWtMenu("moshi/1a2b3c4d")).getByRole("menuitem", { name: "休眠" }));
    expect(onSleepWorktrees).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(stored.sleepingWorktrees).toContain(`host-1\u0000${WT}\u0000worktree`));
    rerender(renderHub());
    expect(within(worktreeRow("moshi/1a2b3c4d")).getByRole("img", { name: "休眠中" })).toBeInTheDocument();
    fireEvent.click(within(openWtMenu("moshi/1a2b3c4d")).getByRole("menuitem", { name: "唤醒" }));
    expect(stored.sleepingWorktrees).toBeUndefined();
    rerender(renderHub());

    // 2. Mark Unread & Mark Read
    fireEvent.click(within(openWtMenu("moshi/1a2b3c4d")).getByRole("menuitem", { name: "标记为未读" }));
    expect(stored.unreadWorktrees).toContain(`host-1\u0000${WT}\u0000worktree`);
    rerender(renderHub());
    expect(within(worktreeRow("moshi/1a2b3c4d")).getByRole("img", { name: "未读" })).toBeInTheDocument();
    fireEvent.click(within(openWtMenu("moshi/1a2b3c4d")).getByRole("menuitem", { name: "标记为已读" }));
    expect(stored.unreadWorktrees).toBeUndefined();
    rerender(renderHub());

    // 3. Mute & Unmute Notifications
    fireEvent.click(within(openWtMenu("moshi/1a2b3c4d")).getByRole("menuitem", { name: "静音通知" }));
    expect(stored.mutedWorktrees).toContain(`host-1\u0000${WT}\u0000worktree`);
    rerender(renderHub());
    expect(within(worktreeRow("moshi/1a2b3c4d")).getByRole("img", { name: "已静音通知" })).toBeInTheDocument();
    fireEvent.click(within(openWtMenu("moshi/1a2b3c4d")).getByRole("menuitem", { name: "取消静音" }));
    expect(stored.mutedWorktrees).toBeUndefined();
    rerender(renderHub());

    // 4. Pin & Workflow Status
    fireEvent.click(within(openWtMenu("moshi/1a2b3c4d")).getByRole("menuitem", { name: "固定" }));
    expect(stored.pinnedWorktrees).toEqual([{ hostId: "host-1", path: WT }]);
    rerender(renderHub());
    expect(within(worktreeRow("moshi/1a2b3c4d")).getByRole("img", { name: "已固定" })).toBeInTheDocument();

    fireEvent.click(within(openWtMenu("moshi/1a2b3c4d")).getByRole("menuitem", { name: "移至状态" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "移至状态" })).getByRole("menuitemradio", { name: "待评审" }));
    expect(stored.worktreeStatuses?.[`host-1\u0000${WT}\u0000worktree`]).toBe("review");
    rerender(renderHub());
    expect(within(worktreeRow("moshi/1a2b3c4d")).getByText("待评审")).toBeInTheDocument();

    // 5. Edit Details dialog (custom alias + notes)
    fireEvent.click(within(openWtMenu("moshi/1a2b3c4d")).getByRole("menuitem", { name: "编辑详情…" }));
    const detailsDialog = await screen.findByRole("dialog", { name: "编辑工作树详情" });
    fireEvent.change(within(detailsDialog).getByLabelText("显示名称（别名）"), { target: { value: "支付重构" } });
    fireEvent.change(within(detailsDialog).getByLabelText("备注 / 说明"), { target: { value: "等待联调" } });
    fireEvent.click(within(detailsDialog).getByRole("button", { name: "保存" }));
    expect(stored.worktreeDetails?.[`host-1\u0000${WT}\u0000worktree`]).toEqual({ title: "支付重构", notes: "等待联调" });
    rerender(renderHub());
    expect(worktreeRow("支付重构")).toBeInTheDocument();

    // 6. Hand off to Bot
    fireEvent.click(within(openWtMenu("支付重构")).getByRole("menuitem", { name: "交给 Bot…" }));
    expect(onHandToBot).toHaveBeenCalledWith(expect.objectContaining({ label: "支付重构" }));

    // 7. Open In (local macOS host)
    fireEvent.click(within(openWtMenu("支付重构")).getByRole("menuitem", { name: "打开于" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "打开于" })).getByRole("menuitem", { name: "访达" }));
    expect(invoke).toHaveBeenCalledWith(worktreeChannels.openIn, { hostId: "host-1", path: WT, target: "finder" });

    // 8. Parent & Children hierarchy + collapsible N 个子项 pill
    fireEvent.click(within(openWtMenu("支付重构")).getByRole("menuitem", { name: "父级与子级" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "父级与子级" })).getByRole("menuitem", { name: "设为子项…" }));
    const parentDialog = await screen.findByRole("dialog", { name: "选择父工作树" });
    fireEvent.click(within(parentDialog).getByLabelText(/main/u));
    fireEvent.click(within(parentDialog).getByRole("button", { name: "确定" }));
    expect(stored.worktreeParents?.[`host-1\u0000${WT}\u0000worktree`]).toBe(`host-1\u0000${REPO}\u0000worktree`);
    rerender(renderHub());
    const childPill = within(worktreeRow("main")).getByRole("button", { name: /1 个子项/u });
    expect(childPill).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(childPill);
    expect(childPill).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(childPill);

    // 9. Sleep all descendants submenu on parent
    fireEvent.click(within(openWtMenu("main")).getByRole("menuitem", { name: "休眠" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "休眠" })).getByRole("menuitem", { name: "休眠所有子工作树 (1)" }));
    await waitFor(() => expect(stored.sleepingWorktrees).toContain(`host-1\u0000${WT}\u0000worktree`));

    // 10. Project Group submenu -> create new project group
    fireEvent.click(within(openWtMenu("main")).getByRole("menuitem", { name: "项目组" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "项目组" })).getByRole("menuitem", { name: "新建项目组…" }));
    const groupDialog = await screen.findByRole("dialog", { name: "新建项目组" });
    fireEvent.change(within(groupDialog).getByLabelText("项目组名称"), { target: { value: "核心业务" } });
    fireEvent.click(within(groupDialog).getByRole("button", { name: "创建并加入" }));
    expect(stored.folders?.some((f) => f.name === "核心业务")).toBe(true);
    expect(stored.worktreeGroups?.[`host-1\u0000${REPO}`]).toBeDefined();

    // 11. Remove Project from ELO (main checkout)
    fireEvent.click(within(openWtMenu("main")).getByRole("menuitem", { name: "从 ELO 中移除项目" }));
    expect(onRemoveProject).toHaveBeenCalledWith(expect.objectContaining({
      hostId: "host-1",
      repo: REPO,
      worktreePaths: expect.arrayContaining([REPO, WT, EXTERNAL]),
    }));

    // 12. New Child Worktree passes forceWorktree: true
    fireEvent.click(within(openWtMenu("main")).getByRole("menuitem", { name: "父级与子级" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "父级与子级" })).getByRole("menuitem", { name: "新建子工作树…" }));
    expect(onNewSession).toHaveBeenLastCalledWith({
      hostId: "host-1",
      directory: REPO,
      parentWorktreeKey: `host-1\u0000${REPO}\u0000worktree`,
      forceWorktree: true,
    });

    // 13. Quick "删除所属工作树…" in session right-click menu for linked worktree (absent on main checkout session)
    const wtSessionBtn = within(worktreeRow("支付重构")).getByRole("button", { name: /s-wt/u });
    fireEvent.contextMenu(wtSessionBtn);
    const sessionMenu = screen.getByRole("menu", { name: "会话操作" });
    expect(within(sessionMenu).getByRole("menuitem", { name: "删除所属工作树…" })).toBeInTheDocument();
    fireEvent.click(within(sessionMenu).getByRole("menuitem", { name: "删除所属工作树…" }));
    expect(await screen.findByRole("dialog", { name: "删除 worktree「支付重构」？" })).toBeInTheDocument();
  });

  it("wakes and expands a collapsed sleeping worktree on row click without clobbering state, and expands both machine and directory on Project Group click", async () => {
    const wtKey = `host-1\u0000${WT}\u0000worktree`;
    const dirKey = `host-1\u0000${REPO}`;
    stored = {
      directories: [],
      expanded: ["host:host-1"],
      collapsed: [wtKey],
      sleepingWorktrees: [wtKey],
    };
    const { rerender } = render(hub());
    await screen.findByText("moshi/1a2b3c4d");

    fireEvent.click(worktreeRow("moshi/1a2b3c4d").querySelector(".sidebar-folder__main")!);
    expect(stored.sleepingWorktrees).toBeUndefined();
    expect(stored.collapsed ?? []).not.toContain(wtKey);
    rerender(hub());
    expect(within(worktreeRow("moshi/1a2b3c4d")).queryByRole("img", { name: "休眠中" })).toBeNull();
    expect(sessionsIn(worktreeRow("moshi/1a2b3c4d"))).toEqual(["s-wt"]);

    // Project Group click expands both a collapsed machine folder and a collapsed directory folder.
    stored = {
      directories: [{ hostId: "host-1", path: REPO }],
      expanded: ["folder:g1"],
      collapsed: [dirKey],
      folders: [{ id: "g1", name: "核心组", items: [] }],
      worktreeGroups: { [dirKey]: "g1" },
    };
    rerender(hub());
    const groupRepoButton = screen.getByRole("button", { name: /app/u });
    fireEvent.click(groupRepoButton);
    expect(stored.expanded).toContain("host:host-1");
    expect(stored.collapsed ?? []).not.toContain(dirKey);
  });

  it("does not mark worktree sleeping if teardown rejects or if Wake supersedes pending Sleep", async () => {
    const wtKey = `host-1\u0000${WT}\u0000worktree`;
    const openWtMenu = (name: string): HTMLElement => {
      fireEvent.click(within(worktreeRow(name)).getByRole("button", { name: `worktree 操作: ${name}` }));
      return screen.getByRole("menu", { name: "worktree 操作" });
    };

    // Case 1: teardown fails -> worktree is NOT marked sleeping
    const failingSleep = vi.fn(async () => { throw new Error("teardown failed"); });
    const { rerender } = render(hub({ onSleepWorktrees: failingSleep }));
    await screen.findByText("moshi/1a2b3c4d");
    fireEvent.click(within(openWtMenu("moshi/1a2b3c4d")).getByRole("menuitem", { name: "休眠" }));
    await waitFor(() => expect(failingSleep).toHaveBeenCalledTimes(1));
    await act(async () => { await Promise.resolve(); });
    expect(stored.sleepingWorktrees).toBeUndefined();

    // Case 2: Sleep pending -> Wake happens -> pending Sleep resolves -> stays awake
    let resolveSleep!: () => void;
    const pendingSleep = vi.fn(() => new Promise<void>((resolve) => { resolveSleep = resolve; }));
    rerender(hub({ onSleepWorktrees: pendingSleep }));
    fireEvent.click(within(openWtMenu("moshi/1a2b3c4d")).getByRole("menuitem", { name: "休眠" }));
    expect(pendingSleep).toHaveBeenCalledTimes(1);
    expect(stored.sleepingWorktrees).toBeUndefined();

    // Simulate Wake via new session on sleeping or direct wake: mark sleeping briefly to trigger wake or click + new session
    stored = { ...stored, sleepingWorktrees: [wtKey] };
    rerender(hub({ onSleepWorktrees: pendingSleep }));
    fireEvent.click(within(openWtMenu("moshi/1a2b3c4d")).getByRole("menuitem", { name: "唤醒" }));
    expect(stored.sleepingWorktrees).toBeUndefined();

    await act(async () => {
      resolveSleep();
      await Promise.resolve();
    });
    expect(stored.sleepingWorktrees).toBeUndefined();
  });

  it("preserves newly hovered adjacent submenu and supports ArrowRight / ArrowLeft / Escape keyboard navigation", async () => {
    render(hub());
    await screen.findByText("moshi/1a2b3c4d");

    fireEvent.click(within(worktreeRow("moshi/1a2b3c4d")).getByRole("button", { name: "worktree 操作: moshi/1a2b3c4d" }));
    const rootMenu = screen.getByRole("menu", { name: "worktree 操作" });

    // Adjacent hover transition: moving from 移至状态 to 复制 must not let 移至状态's close timer close 复制.
    vi.useFakeTimers();
    try {
      const statusSub = within(rootMenu).getByRole("menuitem", { name: "移至状态" }).parentElement!;
      const copySub = within(rootMenu).getByRole("menuitem", { name: "复制" }).parentElement!;
      fireEvent.mouseEnter(statusSub);
      expect(screen.getByRole("menu", { name: "移至状态" })).toBeInTheDocument();
      fireEvent.mouseLeave(statusSub);
      fireEvent.mouseEnter(copySub);
      expect(screen.getByRole("menu", { name: "复制" })).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(200); });
      expect(screen.getByRole("menu", { name: "复制" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }

    // Keyboard navigation: ArrowRight opens submenu & focuses first enabled item; ArrowLeft closes only submenu & returns focus to trigger.
    const lineageTrigger = within(rootMenu).getByRole("menuitem", { name: "父级与子级" });
    lineageTrigger.focus();
    fireEvent.keyDown(lineageTrigger, { key: "ArrowRight" });
    const lineageMenu = screen.getByRole("menu", { name: "父级与子级" });
    const firstItem = within(lineageMenu).getByRole("menuitem", { name: "新建子工作树…" });
    expect(document.activeElement).toBe(firstItem);

    fireEvent.keyDown(firstItem, { key: "ArrowLeft" });
    expect(screen.queryByRole("menu", { name: "父级与子级" })).toBeNull();
    expect(screen.getByRole("menu", { name: "worktree 操作" })).toBeInTheDocument();
    expect(document.activeElement).toBe(lineageTrigger);

    // Escape closes only the open submenu first, keeping root menu open; second Escape closes root menu.
    fireEvent.keyDown(lineageTrigger, { key: "ArrowRight" });
    const reopenedSub = screen.getByRole("menu", { name: "父级与子级" });
    fireEvent.keyDown(within(reopenedSub).getByRole("menuitem", { name: "新建子工作树…" }), { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "父级与子级" })).toBeNull();
    expect(screen.getByRole("menu", { name: "worktree 操作" })).toBeInTheDocument();
    expect(document.activeElement).toBe(lineageTrigger);
  });
});

it("keeps mixed rows scoped to their checkout, preserving panes and appending new items", async () => {
  const list = [session("s-main", REPO), session("tab", WT), session("pane", `${WT}/sub`), session("second", WT)];
  const chat = { id: "c", hostId: "host-1", cwd: WT, agent: "codex" as const, title: "conversation", status: "idle" as const, createdAt: "2026-11-20T00:00:00Z" };
  stored.sessionOrders = { [`host-1\0${WT}`]: ["chat:c", "session:second", "session:tab"] };
  const props: Partial<SessionHubProps> = { chats: { list: [chat], onSelect: vi.fn(), onEnd: vi.fn(), onDelete: vi.fn() }, paneParents: { pane: "tab" } };
  const { rerender } = render(hub(props, list));
  await screen.findByText("moshi/1a2b3c4d");
  expect(sessionsIn(worktreeRow("moshi/1a2b3c4d"))).toEqual(["conversation", "second", "tab", "pane"]);
  const source = document.querySelector<HTMLElement>('[data-chat-id="c"]')!;
  const main = document.querySelector<HTMLElement>('[data-session-id="s-main"]')!;
  const second = document.querySelector<HTMLElement>('[data-session-id="second"]')!;
  const transfer = { setData: vi.fn(), setDragImage: vi.fn(), effectAllowed: "none", dropEffect: "none" };
  fireEvent.dragStart(source, { dataTransfer: transfer });
  fireEvent.dragOver(main, { dataTransfer: transfer });
  expect(main.className).not.toMatch(/drop-/);
  fireEvent.drop(main, { dataTransfer: transfer });
  expect(stored.sessionOrders[`host-1\0${WT}`]).toEqual(["chat:c", "session:second", "session:tab"]);
  // A real before/after gesture in the same checkout accepts the chat.
  vi.spyOn(second, "getBoundingClientRect").mockReturnValue({ top: 0, height: 30 } as DOMRect);
  fireEvent.dragStart(source, { dataTransfer: transfer });
  const event = (type: string) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY: 25 });
    Object.defineProperty(event, "dataTransfer", { value: transfer });
    return event;
  };
  fireEvent(second, event("dragover"));
  expect(second).toHaveClass("sidebar-session-shell--drop-after");
  fireEvent(second, event("drop"));
  rerender(hub(props, [...list, session("new", WT)]));
  expect(sessionsIn(worktreeRow("moshi/1a2b3c4d"))).toEqual(["second", "conversation", "tab", "pane", "new"]);
  fireEvent.contextMenu(document.querySelector('[data-chat-id="c"] .sidebar-session')!);
  fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "上移" }));
  rerender(hub(props, list));
  expect(sessionsIn(worktreeRow("moshi/1a2b3c4d"))[0]).toBe("conversation");
});

describe("sidebar view and swipe deletion", () => {
  it("folds the main checkout into the repository label while preserving main sessions and chats", async () => {
    stored.sidebarViewSettings = { hideMainCheckout: true };
    render(hub({ chats: { list: [{ id: "main-chat", hostId: "host-1", cwd: REPO, agent: "codex", title: "Main chat", createdAt: "2026-11-30T00:00:00Z", status: "working" }], onSelect: vi.fn(), onEnd: vi.fn(), onDelete: vi.fn() } }));
    await screen.findByText("main · checkout");
    expect(document.querySelectorAll(".sidebar-worktree__tag")).toHaveLength(0);
    expect(document.querySelector('[data-session-id="s-main"]')).toBeInTheDocument();
    const directory = document.querySelector<HTMLElement>(".sidebar-directory")!;
    const items = directory.querySelector<HTMLElement>(":scope > .sidebar-folder__items")!;
    expect(items.querySelector(':scope > [data-session-id="s-main"]')).toBeInTheDocument();
    expect(items.querySelector(':scope > [data-chat-id="main-chat"]')).toBeInTheDocument();
    expect(items.firstElementChild?.getAttribute("data-session-id")).toBe("s-main");
    expect(worktreeRow("moshi/1a2b3c4d")).toBeInTheDocument();
  });

  it("reveals one swipe row at a time, handles natural-scroll direction and closes on outside, vertical scroll, drag and Escape", async () => {
    const onDeleteSession = vi.fn();
    render(hub({ onDeleteSession }));
    await screen.findByText("主 checkout");
    fireEvent.click(worktreeRow("main").querySelector(".sidebar-folder__main")!);
    fireEvent.click(worktreeRow("moshi/1a2b3c4d").querySelector(".sidebar-folder__main")!);
    const mainSession = document.querySelector<HTMLElement>('[data-session-id="s-main"]')!;
    const linkedSession = document.querySelector<HTMLElement>('[data-session-id="s-wt"]')!;
    const wheel = (element: HTMLElement, deltaX = 45, deltaY = 0): void => { fireEvent.wheel(element, { deltaX, deltaY }); };
    wheel(mainSession, -60);
    expect(screen.queryByRole("button", { name: "删除会话: s-main" })).toBeNull();
    wheel(mainSession, 20); wheel(mainSession, 20);
    expect(screen.getByRole("button", { name: "删除会话: s-main" })).toBeInTheDocument();
    wheel(linkedSession);
    expect(screen.queryByRole("button", { name: "删除会话: s-main" })).toBeNull();
    const linkedDelete = screen.getByRole("button", { name: "删除会话: s-wt" });
    fireEvent.click(linkedDelete);
    expect(onDeleteSession).toHaveBeenCalledWith(expect.objectContaining({ id: "s-wt" }));
    for (const close of [() => fireEvent.keyDown(document, { key: "Escape" }), () => fireEvent.mouseDown(document.body), () => wheel(mainSession, 0, 50), () => fireEvent.dragStart(mainSession, { dataTransfer: { setData: vi.fn() } }), () => wheel(mainSession, -50)]) {
      wheel(mainSession); expect(screen.getByRole("button", { name: "删除会话: s-main" })).toBeInTheDocument();
      close(); expect(screen.queryByRole("button", { name: "删除会话: s-main" })).toBeNull();
    }
  });

  it("never swipes the main checkout and routes linked-worktree swipes through the delete dialog", async () => {
    render(hub());
    await screen.findByText("主 checkout");
    fireEvent.wheel(worktreeRow("main").querySelector(".sidebar-folder__row")!, { deltaX: 60, deltaY: 0 });
    expect(screen.queryByRole("button", { name: "删除工作树: main" })).toBeNull();
    fireEvent.wheel(worktreeRow("moshi/1a2b3c4d").querySelector(".sidebar-folder__row")!, { deltaX: 60, deltaY: 0 });
    fireEvent.click(screen.getByRole("button", { name: "删除工作树: moshi/1a2b3c4d" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("删除 worktree");
    expect(await screen.findByText(/2 个未提交的更改会丢失/)).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalledWith(worktreeCleanupChannels.remove, expect.anything());
  });

  it("swipes chats through their existing onDelete callback", async () => {
    const onDelete = vi.fn();
    const chat = { id: "main-chat", hostId: "host-1", cwd: REPO, agent: "codex" as const, title: "Main chat", createdAt: "2026-11-30T00:00:00Z", status: "stopped" as const };
    stored.sidebarViewSettings = { hideMainCheckout: true };
    render(hub({ chats: { list: [chat], onSelect: vi.fn(), onEnd: vi.fn(), onDelete } }));
    await screen.findByText("Main chat");
    fireEvent.wheel(document.querySelector('[data-chat-id="main-chat"]')!, { deltaX: 60, deltaY: 0 });
    fireEvent.click(screen.getByRole("button", { name: "删除: Main chat" }));
    expect(onDelete).toHaveBeenCalledWith(chat);
  });

  it("silently removes clean worktrees with confirmations off and still reports kept branches", async () => {
    const clean = candidate(); clean.git = { ...clean.git, clean: true, changes: 0, changeSamples: [], unpushed: 0 }; clean.flags = [];
    const baseInvoke = invoke.getMockImplementation()! as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel: string, payload?: unknown) => channel === worktreeCleanupChannels.inspect ? Promise.resolve(clean) : baseInvoke(channel, payload));
    render(hub({ confirmDeleteWorktree: false }));
    await screen.findByText("主 checkout");
    fireEvent.wheel(worktreeRow("moshi/1a2b3c4d").querySelector(".sidebar-folder__row")!, { deltaX: 60, deltaY: 0 });
    fireEvent.click(screen.getByRole("button", { name: "删除工作树: moshi/1a2b3c4d" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(worktreeCleanupChannels.remove, expect.objectContaining({ acknowledged: true, endSessions: true, deleteBranch: true })));
    expect(await screen.findByText(/分支 moshi\/1a2b3c4d 保留了/)).toBeInTheDocument();
  });

  it("opens explicit review for dirty worktrees even when confirmations are off", async () => {
    render(hub({ confirmDeleteWorktree: false }));
    await screen.findByText("主 checkout");
    fireEvent.contextMenu(worktreeRow("moshi/1a2b3c4d").querySelector(".sidebar-folder__main")!, { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: "删除工作树" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("删除 worktree");
    expect(await screen.findByText(/2 个未提交的更改会丢失/)).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalledWith(worktreeCleanupChannels.remove, expect.anything());
  });

  it("places view settings before the bell, persists controls and hides hidden-worktree entry", async () => {
    const { rerender } = render(hub());
    await screen.findByText("主 checkout");
    const trigger = screen.getByRole("button", { name: "侧栏视图设置" });
    expect(trigger.nextElementSibling?.querySelector("button")?.getAttribute("aria-label")).toContain("查看收件箱");
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("switch", { name: "隐藏「隐藏的 worktree」入口" }));
    expect(stored.sidebarViewSettings).toEqual({ hideHiddenWorktreesSection: true });
    rerender(hub());
    expect(screen.queryByText("1 个隐藏的 worktree")).toBeNull();
    expect(trigger.querySelector(".sidebar-view-trigger__dot")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "状态" })); rerender(hub());
    expect(document.querySelector(".sidebar-machine")).toBeNull();
    expect(document.querySelector(".sidebar-status-group__header")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重置筛选" }));
    expect(stored.sidebarViewSettings).toBeUndefined();
  });

  it("folds stale empty worktrees past the configured day threshold while keeping fresh empty ones visible, and expands on click", async () => {
    const stalePath = "/root/.moshi/worktrees/app-stale";
    const freshPath = "/root/.moshi/worktrees/app-fresh";
    const now = Date.now();
    const withEmptyOverview: WorktreeOverview = {
      ...overview,
      repos: [{
        path: REPO,
        worktrees: [
          ...overview.repos[0].worktrees,
          { path: stalePath, main: false, branch: "feat/stale-empty", bare: false, locked: false, prunable: false, moshi: true, activityAt: now - 10 * 86_400_000 },
          { path: freshPath, main: false, branch: "feat/fresh-empty", bare: false, locked: false, prunable: false, moshi: true, activityAt: now - 12 * 3_600_000 },
        ],
      }],
    };
    invoke.mockImplementation(async (channel: string) => (channel === worktreeChannels.overview ? withEmptyOverview : undefined));
    const { rerender } = render(hub());
    await screen.findByText("feat/stale-empty");
    expect(screen.getByText("feat/fresh-empty")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "侧栏视图设置" }));
    fireEvent.click(within(screen.getByRole("group", { name: "折叠久未用的空 worktree" })).getByRole("button", { name: "7天" }));
    expect(stored.sidebarViewSettings).toEqual({ hideEmptyWorktreesDays: 7 });
    rerender(hub());

    // Fresh empty worktree stays visible; stale empty worktree is folded into the collapsible entry.
    expect(screen.getByText("feat/fresh-empty")).toBeInTheDocument();
    expect(screen.queryByText("feat/stale-empty")).toBeNull();
    const foldedToggle = screen.getByRole("button", { name: "1 个久未使用的空 worktree" });
    expect(foldedToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(foldedToggle);
    expect(foldedToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("feat/stale-empty")).toBeInTheDocument();
  });
});

it("silently deletes a clean owning worktree from the session menu and refreshes metadata", async () => {
  stored.pinnedWorktrees = [{ hostId: "host-1", path: WT }];
  const clean = candidate();
  clean.git = { ...clean.git, clean: true, changes: 0, changeSamples: [], unpushed: 0 };
  clean.flags = [];
  invoke.mockImplementation(async (channel: string) => {
    if (channel === worktreeChannels.overview) return overview;
    if (channel === worktreeCleanupChannels.inspect) return clean;
    if (channel === worktreeCleanupChannels.remove) return { id: "c1", ok: true, endedSessions: ["s-wt"], branch: { name: "topic", outcome: "deleted" } };
    return undefined;
  });
  render(hub({ confirmDeleteWorktree: false }));
  await screen.findByText("主 checkout");
  const toggle = worktreeRow("moshi/1a2b3c4d").querySelector(".sidebar-folder__main")!;
  if (toggle.getAttribute("aria-expanded") === "false") fireEvent.click(toggle);
  fireEvent.contextMenu(document.querySelector('[data-session-id="s-wt"] > button')!, { clientX: 20, clientY: 30 });
  fireEvent.click(screen.getByRole("menuitem", { name: "删除所属工作树…" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(worktreeCleanupChannels.remove, expect.objectContaining({ token: "t1", acknowledged: true })));
  await waitFor(() => expect(stored.pinnedWorktrees).toBeUndefined());
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("renders WorktreeVmBadge in mounted worktree and session sidebar items when VM or hibernation metadata is provided", async () => {
  const wtKey = worktreeKey("host-1", WT);
  const onWake = vi.fn();
  render(
    hub({
      language: "en",
      worktreeVms: {
        [wtKey]: {
          state: "running",
          provider: "devcontainer",
          recipeLabel: "DevContainer",
          hibernation: {
            hibernated: true,
            agentId: "claude-1",
            onWake,
          },
        },
      },
      sessionVms: {
        "s-wt": {
          state: "suspended",
          provider: "modal",
          recipeLabel: "Modal GPU",
        },
      },
    }),
  );

  const row = await waitFor(() => worktreeRow("moshi/1a2b3c4d"));
  expect(within(row).getByRole("button", { name: "DevContainer VM (Running)" })).toBeInTheDocument();
  const wakePill = within(row).getByRole("button", { name: "Hibernated · Click to Resume" });
  fireEvent.click(wakePill);
  expect(onWake).toHaveBeenCalledTimes(1);

  expect(screen.getByRole("button", { name: "Modal GPU VM (Suspended)" })).toBeInTheDocument();
});
