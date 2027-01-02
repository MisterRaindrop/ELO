// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { ipcChannels, type HostSnapshot, type SessionRecord, type SidebarProjectsState } from "../../../shared/contracts";
import { WorktreeJobsContext, WorktreeJobs } from "../cleanup/worktree-jobs";
import { worktreeCleanupChannels, type WorktreeCleanupCandidate } from "../../../shared/worktree-cleanup";
import { worktreeChannels, type WorktreeOverview, type WorktreeOverviewInput } from "../../../shared/worktrees";
import { canFocusTerminal } from "../focus-scope";
import { installMenuKeys } from "../menu-keys";
import { sessionBoardKey } from "../workspace-board/board-projection";
import { WorkspaceBoard } from "../workspace-board/WorkspaceBoard";
import { endSidebarWorktreeDrag, PROJECT_DRAG_MIME, TASK_DRAG_MIME, WORKTREE_DRAG_MIME } from "../workspace-board/sidebar-drag-bridge";
import { endSessionDrag, SESSION_DRAG_TYPE } from "../terminal/session-drag";
import { projectKey } from "./projects";
import { SessionHub, type SessionHubProps } from "./SessionHub";
import type { WorktreeInvoke } from "./useWorktreeOverviews";
import { worktreeKey } from "./worktree-groups";

const REPO = "/srv/app";
const WT = "/root/.moshi/worktrees/app-1a2b3c4d";
const EXTERNAL = "/srv/codex-task/app-review";
const BRANCH = "moshi/1a2b3c4d";
const MAIN_KEY = worktreeKey("host-1", REPO);
const WT_KEY = worktreeKey("host-1", WT);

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
      { path: WT, main: false, branch: BRANCH, bare: false, locked: false, prunable: false, moshi: true, status: { dirty: false, upstream: "origin/x", ahead: 2, behind: 0 } },
      { path: EXTERNAL, main: false, branch: "review", bare: false, locked: false, prunable: false, moshi: false },
    ],
  }],
  checkedAt: 1,
};

const candidate = (extra: Partial<WorktreeCleanupCandidate> = {}): WorktreeCleanupCandidate => ({
  id: "c1", token: "t1", hostId: "host-1", hostName: "dev", repo: REPO, repoName: "app", path: WT, realPath: WT, name: "app-1a2b3c4d",
  branch: BRANCH, head: "abcdef1", missing: false,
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

function cleanCandidate(): WorktreeCleanupCandidate {
  const dirty = candidate();
  return { ...dirty, git: { ...dirty.git, clean: true, changes: 0, changeSamples: [], unpushed: 0 }, flags: [] };
}

let stored: SidebarProjectsState;
let invoke: Mock<(channel: string, payload?: unknown) => Promise<unknown>>;

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  stored = { directories: [], expanded: ["host:host-1"] };
  invoke = vi.fn(async (channel: string, payload?: unknown): Promise<unknown> => {
    if (channel === worktreeChannels.overview) return overview;
    if (channel === worktreeCleanupChannels.inspect) return candidate();
    if (channel === worktreeCleanupChannels.remove) return { id: "c1", ok: true, endedSessions: ["s-wt"], branch: { name: BRANCH, outcome: "kept", reason: "有提交不在主分支或远程上" } };
    if (channel === worktreeChannels.settingsGet) return { hostId: "host-1", repo: REPO, sharedDirectories: ["node_modules"], setupScript: "pnpm install\n", machine: "m-a" };
    if (channel === worktreeChannels.settingsSave) return { ok: true, settings: payload };
    return undefined;
  });
});
afterEach(() => {
  endSessionDrag();
  endSidebarWorktreeDrag();
  cleanup();
  vi.unstubAllGlobals();
});

// A background overview poll may finish between a settings save and the assertion.
function savedSettings(): unknown[] {
  return invoke.mock.calls.filter(([channel]) => channel === worktreeChannels.settingsSave).map(([, value]) => value);
}

function overviewState(...answers: WorktreeOverview[]) {
  return {
    overviews: Object.fromEntries(answers.map((answer) => [answer.hostId, answer])),
    refresh: vi.fn(),
    receive: vi.fn(),
  };
}

function sameRepoHosts() {
  const hosts = ["host-a", "host-b"].map((displayName, index) => {
    const hostId = `host-${index + 1}`;
    const snapshot = host([session(`build-${displayName}`, REPO, { hostId })]);
    snapshot.host = { ...snapshot.host, id: hostId, displayName, address: displayName };
    return snapshot;
  });
  return { hosts, worktreeState: overviewState(overview, { ...overview, hostId: "host-2" }) };
}

// Supply the same overview as the board. Polling tests pass worktreeState: undefined to load it via IPC.
function hub(overrides: Partial<SessionHubProps> = {}, sessions = [session("s-main", REPO), session("s-wt", WT, { runtimeState: "working" })]): React.JSX.Element {
  return (
    <SessionHub
      hosts={[host(sessions)]} language="zh-CN" onSelectSession={vi.fn()} onMoveHost={vi.fn()} onDeleteSession={vi.fn()}
      onMoveSession={vi.fn()} onSyncHost={vi.fn()} onConnectHost={vi.fn()} onNewSession={vi.fn()}
      onSearch={vi.fn()} onOpenTasks={vi.fn()} onOpenAutomation={vi.fn()} onOpenPhone={vi.fn()} onOpenSettings={vi.fn()} onToggleBoard={vi.fn()}
      projects={stored} onProjectsChange={(next) => { stored = next; }}
      worktreeState={overviewState(overview)}
      worktrees={{ invoke: invoke as WorktreeInvoke }}
      {...overrides}
    />
  );
}

function projectGroup(name = "app ☁ dev"): HTMLElement {
  return screen.getByRole("button", { name }).closest<HTMLElement>(".flat-project-group")!;
}

function row(title: string, scope: HTMLElement = document.body): HTMLElement {
  return within(scope).getByText(title, { selector: ".flat-project-row__title" }).closest<HTMLElement>(".flat-project-row")!;
}

function rowTitles(scope: HTMLElement = document.body): string[] {
  return [...scope.querySelectorAll(".flat-project-row__title")].map((item) => item.textContent ?? "");
}

function menuItem(menu: HTMLElement, name: string): HTMLElement {
  return within(menu).getByRole("menuitem", { name });
}

function openDirectoryMenu(name = "app ☁ dev", point?: { clientX: number; clientY: number }): HTMLElement {
  fireEvent.contextMenu(screen.getByRole("button", { name }), point);
  return screen.getByRole("menu", { name: "目录操作" });
}

function openSessionMenu(title: string): HTMLElement {
  fireEvent.contextMenu(row(title));
  return screen.getByRole("menu", { name: "会话操作" });
}

// Occupied checkouts are reached through their session or chat. Empty ones have a row of their own.
function openSessionWorktree(title = "s-wt", label = BRANCH): HTMLElement {
  fireEvent.click(menuItem(openSessionMenu(title), `worktree 操作 · ${label} →`));
  return screen.getByRole("menu", { name: "worktree 操作" });
}

function openEmptyWorktree(title: string, scope?: HTMLElement): HTMLElement {
  fireEvent.contextMenu(row(title, scope));
  return screen.getByRole("menu", { name: "worktree 操作" });
}

function openSubmenu(menu: HTMLElement, name: string): HTMLElement {
  fireEvent.click(menuItem(menu, name));
  return screen.getByRole("menu", { name });
}

describe("SessionHub worktrees", () => {
  it("owns the keyboard across a real sidebar menu, a portal submenu and two Escapes back to xterm", () => {
    const uninstall = installMenuKeys();
    try {
      const terminalKey = vi.fn();
      render(<><div className="xterm"><textarea aria-label="xterm" onKeyDown={terminalKey} /></div>{hub()}</>);
      const terminal = screen.getByRole("textbox", { name: "xterm" });
      terminal.focus();
      expect(fireEvent.mouseDown(row("s-wt"), { button: 2 })).toBe(false);
      expect(fireEvent.mouseDown(row("s-wt"), { button: 0, ctrlKey: true })).toBe(false);
      expect(fireEvent.mouseDown(row("s-wt"), { button: 0 })).toBe(true);
      const sessionMenu = openSessionMenu("s-wt");
      const first = sessionMenu.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')!;
      expect(first).toHaveFocus();
      expect(canFocusTerminal()).toBe(false);
      // Simulate an activation that was already queued before the context menu opened.
      terminal.focus();
      expect(first).toHaveFocus();
      fireEvent.keyDown(first, { key: "ArrowDown" });
      expect(first).not.toHaveFocus();
      fireEvent.click(menuItem(sessionMenu, `worktree 操作 · ${BRANCH} →`));
      const menu = screen.getByRole("menu", { name: "worktree 操作" });
      const copy = menuItem(menu, "复制");
      const navigate = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
      for (let i = 0; i < 24 && document.activeElement !== copy; i++) navigate("ArrowDown");
      expect(copy).toHaveFocus();
      navigate("ArrowRight");
      const sub = screen.getByRole("menu", { name: "复制" });
      expect(menuItem(sub, "复制路径")).toHaveFocus();
      navigate("ArrowDown");
      expect(menuItem(sub, "复制分支名")).toHaveFocus();
      navigate("x");
      fireEvent.keyDown(document.activeElement!, { key: "Escape", isComposing: true });
      expect(sub).toBeInTheDocument();
      navigate("Escape");
      expect(sub).not.toBeInTheDocument();
      expect(copy).toHaveFocus();
      expect(canFocusTerminal()).toBe(false);
      navigate("Escape");
      expect(menu).not.toBeInTheDocument();
      expect(terminal).toHaveFocus();
      expect(canFocusTerminal()).toBe(true);
      expect(terminalKey).not.toHaveBeenCalled();
    } finally {
      uninstall();
    }
  });

  it("passes the original focus through a menu replaced by a modal and wraps Tab at its edges", () => {
    render(<><button type="button">Outside</button>{hub()}</>);
    const before = screen.getByRole("button", { name: "Outside" });
    before.focus();
    fireEvent.click(menuItem(openSessionWorktree(), "编辑详情"));
    const dialog = screen.getByRole("dialog", { name: "编辑工作树详情" });
    const first = within(dialog).getAllByRole("textbox")[0]!;
    const last = within(dialog).getByRole("button", { name: "保存" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "Escape" });
    expect(dialog).not.toBeInTheDocument();
    expect(before).toHaveFocus();
  });

  it("drags session, project, branch and empty checkout rows onto the board while preserving session pane drag", () => {
    const sessions = [session("s-main", REPO), session("s-wt", WT, { runtimeState: "working" })];
    stored.shownWorktrees = [{ hostId: "host-1", path: EXTERNAL }];
    const view = () => (
      <>
        {hub({ boardOpen: true }, sessions)}
        <WorkspaceBoard
          open language="zh-CN" hosts={[host(sessions)]} projects={stored} chats={[]}
          overviews={{ "host-1": overview }} paneParents={{}} where={{}} connectedSessionIds={new Set()}
          unreadCompletedSessionIds={new Set()} onProjectsChange={(next) => { stored = next; }}
          onOpenSession={vi.fn()} onOpenChat={vi.fn()} onNewSession={vi.fn()} onClose={vi.fn()}
        />
      </>
    );
    const { rerender } = render(view());
    const lane = screen.getByRole("region", { name: "Done" });
    const drag = (source: HTMLElement, expectedMimes: readonly string[]) => {
      expect(source).toHaveAttribute("draggable", "true");
      const contents = new Map<string, string>();
      const dataTransfer = {
        get types() { return [...contents.keys()]; },
        getData: (mime: string) => contents.get(mime) ?? "",
        setData: (mime: string, value: string) => contents.set(mime, value),
        dropEffect: "none",
      };
      fireEvent.pointerDown(source, { button: 0, pointerId: 1 });
      fireEvent.dragStart(source, { dataTransfer });
      expect(dataTransfer.types).toEqual(expectedMimes);
      fireEvent.dragOver(lane, { dataTransfer });
      expect(lane).toHaveClass("wb-lane--drag-over");
      expect(dataTransfer.dropEffect).toEqual("move");
      fireEvent.drop(lane, { dataTransfer });
      fireEvent.dragEnd(source, { dataTransfer });
      rerender(view());
    };
    const SESSION_KEY = sessionBoardKey("host-1", "s-wt");
    drag(row("s-wt"), [SESSION_DRAG_TYPE, TASK_DRAG_MIME]);
    expect(stored.workspaceBoardKeys).toEqual([SESSION_KEY]);
    drag(within(row("s-wt")).getByText(BRANCH, { selector: ".flat-project-row__branch-text" }).closest<HTMLElement>(".flat-project-row__branch")!, [WORKTREE_DRAG_MIME]);
    expect(stored.workspaceBoardKeys).toEqual([SESSION_KEY, WT_KEY]);
    expect(within(lane).getByText(BRANCH)).toBeVisible();
    drag(row("review"), [WORKTREE_DRAG_MIME]);
    drag(screen.getByRole("button", { name: "app ☁ dev" }), [PROJECT_DRAG_MIME]);
    expect(stored.worktreeStatuses).toEqual({
      [SESSION_KEY]: "completed", [WT_KEY]: "completed", [worktreeKey("host-1", EXTERNAL)]: "completed", [MAIN_KEY]: "completed",
    });
  });

  it("mutes a deleting checkout and blocks starting, dragging and deleting it only on that host", () => {
    const jobs = new WorktreeJobs(vi.fn(), vi.fn());
    jobs.accept(cleanCandidate(), "accepted");
    const onNewSession = vi.fn();
    render(<WorktreeJobsContext.Provider value={jobs}>{hub({ ...sameRepoHosts(), onNewSession })}</WorktreeJobsContext.Provider>);
    const deleting = row(BRANCH, projectGroup("app ☁ host-a"));
    expect(deleting).toBeDisabled();
    expect(deleting).toHaveTextContent("正在删除…");
    expect(deleting).not.toHaveAttribute("draggable", "true");
    fireEvent.click(deleting);
    fireEvent.contextMenu(deleting);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onNewSession).not.toHaveBeenCalled();
    fireEvent.click(row(BRANCH, projectGroup("app ☁ host-b")));
    expect(onNewSession).toHaveBeenCalledExactlyOnceWith({ hostId: "host-2", directory: WT, fromWorktree: true });
  });

  it("keeps the same repo and branch on two hosts separate and starts sessions in the chosen checkout", () => {
    const onNewSession = vi.fn();
    const props = { ...sameRepoHosts(), onNewSession };
    const { rerender } = render(hub(props));
    expect(document.querySelectorAll(".flat-project-group")).toHaveLength(2);
    for (const [hostName, hostId] of [["host-a", "host-1"], ["host-b", "host-2"]]) {
      const group = projectGroup(`app ☁ ${hostName}`);
      expect(rowTitles(group)).toEqual([`build-${hostName}`, BRANCH]);
      const empty = row(BRANCH, group);
      expect(empty).toHaveAttribute("data-worktree-key", worktreeKey(hostId, WT));
      expect(within(empty).getByText(BRANCH, { selector: ".flat-project-row__branch-text" }).closest(".flat-project-row__branch")).toHaveClass("flat-project-row__branch");
      expect(empty.querySelector(".elo-status-dot")).toBeNull();
      const add = within(group).getByRole("button", { name: `在这里新建会话 · app ☁ ${hostName}` });
      expect(add).toHaveTextContent("+");
      fireEvent.click(add);
      expect(onNewSession).toHaveBeenLastCalledWith({ hostId, directory: REPO });
      fireEvent.click(empty);
      expect(onNewSession).toHaveBeenLastCalledWith({ hostId, directory: WT, fromWorktree: true });
    }
    expect(onNewSession).toHaveBeenCalledTimes(4);

    fireEvent.click(screen.getByRole("button", { name: "app ☁ host-a" }));
    expect(stored.collapsed).toEqual([projectKey("host-1", REPO)]);
    rerender(hub(props));
    expect(rowTitles(projectGroup("app ☁ host-a"))).toEqual([]);
    expect(rowTitles(projectGroup("app ☁ host-b"))).toEqual(["build-host-b", BRANCH]);
  });

  it("scopes header and worktree actions to one host even when both checkout paths match", () => {
    const onCleanupWorktrees = vi.fn();
    const props = { ...sameRepoHosts(), onCleanupWorktrees };
    const { rerender } = render(hub(props));
    fireEvent.click(menuItem(openDirectoryMenu("app ☁ host-b"), "清理 worktree…"));
    expect(onCleanupWorktrees).toHaveBeenCalledExactlyOnceWith({ hostId: "host-2", directory: REPO });

    fireEvent.click(menuItem(openEmptyWorktree(BRANCH, projectGroup("app ☁ host-b")), "标为未读"));
    expect(stored.unreadWorktrees).toEqual([worktreeKey("host-2", WT)]);
    rerender(hub(props));
    const first = row(BRANCH, projectGroup("app ☁ host-a"));
    const second = row(BRANCH, projectGroup("app ☁ host-b"));
    expect(first.querySelector(".elo-status-dot")).toBeNull();
    expect(within(second).getByRole("img", { name: "未读" })).toHaveClass("elo-status-dot--unread");
  });

  it("renders sessions, chats and empty worktrees as title-first siblings with inline branches and one status dot at most", () => {
    const chat = { id: "ask", hostId: "host-1", cwd: WT, agent: "codex" as const, title: "Plan", status: "waiting" as const, createdAt: "2026-11-20T00:00:00Z" };
    const chats = { list: [chat], onSelect: vi.fn(), onEnd: vi.fn(), onDelete: vi.fn() };
    const sessions = [
      session("shell", REPO),
      session("build", WT, { runtimeState: "working", agentType: "claude" }),
      session("tests", WT, { runtimeState: "completed" }),
    ];
    stored.shownWorktrees = [{ hostId: "host-1", path: EXTERNAL }];
    stored.worktreeParents = { [WT_KEY]: MAIN_KEY, [worktreeKey("host-1", EXTERNAL)]: WT_KEY };
    const onSelectSession = vi.fn();
    const onAcknowledgeSession = vi.fn();
    const props = { chats, onSelectSession, onAcknowledgeSession, unreadCompletedSessionIds: new Set(["tests"]) };
    const { rerender } = render(hub({ ...props, selectedSessionId: "build" }, sessions));
    const group = projectGroup();
    expect(document.querySelector(".sidebar-worktree")).toBeNull();
    const items = group.querySelector(":scope > .flat-project-group__items");
    expect(items?.children).toHaveLength(5);
    for (const [title, branch, status, label] of [
      ["shell", "main", "idle", ""],
      ["build", BRANCH, "working", "工作中"],
      ["tests", BRANCH, "unread", "未读"],
      ["Plan", BRANCH, "waiting", "等待处理"],
      ["review", "review", "idle", ""],
    ]) {
      const button = row(title, group);
      expect(button.parentElement).toBe(items);
      expect(button.firstElementChild).toHaveClass("flat-project-row__title");
      expect(button.querySelector("img, .agent-glyph")).toBeNull();
      expect(button.querySelector(":scope > svg")).toBeNull();
      expect(within(button).getByText(branch, { selector: ".flat-project-row__branch-text" }).closest(".flat-project-row__branch")).toHaveClass("flat-project-row__branch");
      expect(button.querySelectorAll(".elo-status-dot")).toHaveLength(status === "idle" ? 0 : 1);
      if (label) expect(within(button).getByRole("img", { name: label })).toHaveClass(`elo-status-dot--${status}`);
    }
    expect(row("build")).toHaveAttribute("aria-current", "true");
    fireEvent.click(row("tests"));
    expect(onSelectSession).toHaveBeenCalledWith(sessions[2]);
    expect(onAcknowledgeSession).toHaveBeenCalledWith("tests");
    fireEvent.click(row("Plan"));
    expect(chats.onSelect).toHaveBeenCalledWith(chat);
    rerender(hub({ ...props, chats: { ...chats, activeId: chat.id } }, sessions));
    expect(row("Plan")).toHaveClass("flat-project-row--active");
    expect(row("build")).not.toHaveClass("flat-project-row--active");
  });

  it.each([
    { path: WT, name: BRANCH, sessionId: "s-wt", main: false },
    { path: REPO, name: "main", sessionId: "s-main", main: true },
  ])("toggles $name on the Workspace Board without changing its status or sessions", ({ path, name, sessionId, main }) => {
    const key = worktreeKey("host-1", path);
    const otherKey = worktreeKey("host-1", EXTERNAL);
    const statuses = { [key]: "in_progress", [otherKey]: "review" };
    stored.workspaceBoardKeys = [otherKey];
    stored.worktreeStatuses = statuses;
    const onDeleteSession = vi.fn();
    const onSleepWorktrees = vi.fn();
    const props = { onDeleteSession, onSleepWorktrees };
    const { rerender } = render(hub(props));
    const openMenu = () => within(openSessionWorktree(sessionId, name));
    const before = stored;

    fireEvent.click(openMenu().getByRole("menuitem", { name: "加入工作区看板" }));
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
    expect(openMenu().getByRole("menuitem", { name: "加入工作区看板" })).toBeInTheDocument();
    expect(row(sessionId)).toHaveAttribute("data-worktree-key", key);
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
    const openMenu = () => within(openDirectoryMenu("plain ☁ dev"));
    const before = stored;

    fireEvent.click(openMenu().getByRole("menuitem", { name: "加入工作区看板" }));
    expect(stored.workspaceBoardKeys).toEqual([key]);
    stored = { ...stored, workspaceBoardKeys: [key, directoryKey] };
    rerender(hub(props, sessions));
    fireEvent.click(openMenu().getByRole("menuitem", { name: "移出看板" }));
    expect(stored).toEqual(before);
    expect(screen.getByText("s-plain")).toBeInTheDocument();
  });

  it("reorders project groups from the header menu and drags a session to the workspace", () => {
    const path = "/srv/plain";
    const peerPath = "/srv/peer";
    stored.directoryOrders = { "host-1": [path, peerPath] };
    const props = { boardOpen: true, worktrees: undefined };
    const sessions = [session("s-plain", path), session("s-peer", peerPath)];
    const { rerender } = render(hub(props, sessions));
    expect(rowTitles()).toEqual(["s-plain", "s-peer"]);
    fireEvent.click(menuItem(openDirectoryMenu("plain ☁ dev"), "下移"));
    expect(stored.directoryOrders?.["host-1"]).toEqual([peerPath, path]);
    expect(stored.workspaceBoardKeys).toBeUndefined();
    rerender(hub(props, sessions));
    expect(rowTitles()).toEqual(["s-peer", "s-plain"]);

    const source = row("s-plain");
    expect(source).toHaveAttribute("draggable", "true");
    const dataTransfer = { setData: vi.fn() };
    fireEvent.dragStart(source, { dataTransfer });
    expect(dataTransfer.setData).toHaveBeenCalledWith(SESSION_DRAG_TYPE, "s-plain");
    fireEvent.dragEnd(source, { dataTransfer });
  });

  it("uses canonical board keys from an aliased repository header and a filed chat's worktree menu", () => {
    const alias = "/links/project-alias";
    stored.directories = [{ hostId: "host-1", path: alias }];
    stored.folders = [{ id: "filed", name: "Filed", items: ["chat:linked"] }];
    stored.expanded.push("folder:filed");
    const answer: WorktreeOverview = { ...overview, directories: { ...overview.directories, [alias]: { repo: REPO, worktree: REPO, top: true } } };
    const chat = { id: "linked", hostId: "host-1", cwd: `${WT}/sub`, agent: "codex" as const, title: "Filed chat", status: "idle" as const, createdAt: "2026-11-20T00:00:00Z" };
    const props = {
      boardOpen: true,
      worktreeState: overviewState(answer),
      chats: { list: [chat], onSelect: vi.fn(), onEnd: vi.fn(), onDelete: vi.fn() },
    };
    const sessions = [session("main", alias)];
    const { rerender } = render(hub(props, sessions));
    expect(rowTitles(projectGroup("project-alias ☁ dev"))).toEqual(["main"]);
    expect(screen.getByRole("region", { name: "Filed" })).toContainElement(row("Filed chat"));
    fireEvent.click(menuItem(openDirectoryMenu("project-alias ☁ dev"), "加入工作区看板"));
    expect(stored.workspaceBoardKeys).toEqual([MAIN_KEY]);

    rerender(hub(props, sessions));
    fireEvent.contextMenu(row("Filed chat"));
    const chatMenu = screen.getByRole("menu", { name: "聊天操作" });
    expect(menuItem(chatMenu, "文件夹操作 · Filed →")).toBeInTheDocument();
    fireEvent.click(menuItem(chatMenu, `worktree 操作 · ${BRANCH} →`));
    fireEvent.click(menuItem(screen.getByRole("menu", { name: "worktree 操作" }), "加入工作区看板"));
    expect(stored.workspaceBoardKeys).toEqual([MAIN_KEY, WT_KEY]);
  });

  it("keeps a pinned directory visible as a linked worktree and omits the empty prunable Moshi checkout", () => {
    stored.directories = [{ hostId: "host-1", path: EXTERNAL }];
    const repo = overview.repos[0];
    const answer: WorktreeOverview = {
      ...overview,
      repos: [{ ...repo, worktrees: repo.worktrees.map((entry) => entry.path === WT ? { ...entry, prunable: true } : entry) }],
    };
    render(hub({ worktreeState: overviewState(answer) }, [session("s-main", REPO)]));
    expect(rowTitles(projectGroup())).toEqual(["s-main", "review"]);
    expect(row("review")).toHaveAttribute("data-worktree-key", worktreeKey("host-1", EXTERNAL));
    expect(screen.queryByText("app-review")).toBeNull();
  });

  it.each([EXTERNAL, `${EXTERNAL}/src`, "/links/review/src"])("hides the linked worktree and clears its directory pin at %s", (path) => {
    const retained = [{ hostId: "host-1", path: `${EXTERNAL}2` }, { hostId: "host-2", path: path }];
    stored.directories = [{ hostId: "host-1", path }, ...retained];
    const answer: WorktreeOverview = {
      ...overview,
      directories: { ...overview.directories, "/links/review/src": { repo: REPO, worktree: EXTERNAL } },
    };
    const props = { worktreeState: overviewState(answer) };
    const { rerender } = render(hub(props));
    fireEvent.click(menuItem(openEmptyWorktree("review"), "隐藏"));
    expect(stored.directories).toEqual(retained);

    rerender(hub(props));
    expect(screen.queryByText("review")).toBeNull();
    expect(within(openDirectoryMenu()).getByRole("button", { name: "1 个隐藏的 worktree" })).toBeInTheDocument();
  });

  it.each([false, true])("unpins directories from a Moshi checkout's menu with an explicit worktree pin set to %s", (explicitPin) => {
    stored.directories = [{ hostId: "host-1", path: WT }, { hostId: "host-1", path: `${WT}/src` }];
    if (explicitPin) stored.pinnedWorktrees = [{ hostId: "host-1", path: WT }];
    const { rerender } = render(hub());
    const menu = openSessionWorktree();
    expect(within(menu).queryByRole("menuitem", { name: "隐藏" })).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "取消固定" }));
    expect(stored.directories).toEqual([]);
    expect(stored.pinnedWorktrees).toBeUndefined();

    rerender(hub());
    expect(menuItem(openSessionWorktree(), "固定")).toBeInTheDocument();
  });

  it("lists and attaches the machine's other terminals through the project header", async () => {
    const terminal = { name: "external-terminal", backend: "moshi", terminalId: "d0123456789", cwd: `${EXTERNAL}/src`, windows: 1, attachedClients: 0 };
    const listHostSessions = vi.fn().mockResolvedValue([terminal]);
    const onAttachSession = vi.fn().mockResolvedValue(undefined);
    render(hub({ listHostSessions, onAttachSession }));
    const directory = openDirectoryMenu();
    expect(listHostSessions).not.toHaveBeenCalled();
    fireEvent.click(menuItem(directory, "文件夹操作 · dev →"));
    const menu = screen.getByRole("menu", { name: "文件夹操作" });
    const attach = await within(menu).findByRole("button", { name: "接入 external-terminal" });
    expect(listHostSessions).toHaveBeenCalledWith("host-1");
    await act(async () => { fireEvent.click(attach); });
    expect(onAttachSession).toHaveBeenCalledWith(expect.objectContaining({ id: "host-1" }), terminal);
  });

  it("drops cached worktrees and polls again when the same host ID points to a different SSH address", async () => {
    const machine = host([session("s-main", REPO)]);
    const { rerender } = render(hub({ worktreeState: undefined, hosts: [machine] }));
    await screen.findByText(BRANCH, { selector: ".flat-project-row__branch-text" });
    invoke.mockImplementation(async (channel) => channel === worktreeChannels.overview
      ? { hostId: machine.host.id, directories: {}, repos: [], checkedAt: 2 } : undefined);
    rerender(hub({ worktreeState: undefined, hosts: [{ ...machine, host: { ...machine.host, address: "10.0.0.6" } }] }));
    expect(screen.queryByText(BRANCH, { selector: ".flat-project-row__branch-text" })).toBeNull();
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
      const props = { worktreeState: undefined, listHostSessions, onAttachSession: vi.fn(async () => undefined) };
      const queriedHosts = () => invoke.mock.calls.filter(([channel]) => channel === worktreeChannels.overview)
        .map(([, input]) => (input as WorktreeOverviewInput).hostId);
      const { rerender } = render(hub({ ...props, hosts: [first, second] }));
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      const replacementInvoke = (channel: string, payload?: unknown) => invoke(channel, payload);
      rerender(hub({ ...props, hosts: [first, second], worktrees: { invoke: replacementInvoke as WorktreeInvoke } }));
      await act(async () => { await vi.advanceTimersByTimeAsync(101); });
      expect(queriedHosts()).toEqual(["host-1", "host-2"]);
      expect(listHostSessions).not.toHaveBeenCalled();

      const moved = { ...first, sessions: [session("s-main", "/srv/moved")] };
      rerender(hub({ ...props, hosts: [moved, second] }));
      await act(async () => { await vi.advanceTimersByTimeAsync(301); });
      expect(queriedHosts()).toEqual(["host-1", "host-2", "host-1"]);

      rerender(hub({ ...props, hosts: [moved, second], sidebarVisible: false }));
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(queriedHosts()).toHaveLength(3);
      rerender(hub({ ...props, hosts: [moved, second], sidebarVisible: false, boardOpen: true }));
      await act(async () => { await vi.advanceTimersByTimeAsync(301); });
      expect(queriedHosts()).toEqual(["host-1", "host-2", "host-1", "host-1", "host-2"]);
      expect(listHostSessions).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("collapses all subdirectory sessions together and targets their checkout root for new sessions and deletion", async () => {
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
    const props = { worktreeState: overviewState(answer), onNewSession, terminalNotes: { "wt-pkg": { cwd: `${WT}/pkg` } } };
    const { rerender } = render(hub(props, sessions));
    expect(document.querySelectorAll(".flat-project-group")).toHaveLength(1);
    expect(rowTitles(projectGroup())).toEqual(["main-src", "main-docs", "wt-pkg", "review-pkg"]);
    expect(within(row("wt-pkg")).getByText(BRANCH, { selector: ".flat-project-row__branch-text" })).toBeInTheDocument();
    expect(within(row("review-pkg")).getByText("review", { selector: ".flat-project-row__branch-text" })).toBeInTheDocument();

    const toggle = screen.getByRole("button", { name: "app ☁ dev" });
    fireEvent.click(toggle);
    expect(stored.collapsed).toEqual([projectKey("host-1", REPO)]);
    const updated = [...sessions, session("main-lib", `${REPO}/src/lib`)];
    rerender(hub(props, updated));
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(rowTitles()).toEqual([]);
    fireEvent.click(toggle);
    rerender(hub(props, updated));
    expect(rowTitles()).toEqual(["main-src", "main-docs", "main-lib", "wt-pkg", "review-pkg"]);
    expect(within(projectGroup()).getAllByText("main", { selector: ".flat-project-row__branch-text" })).toHaveLength(3);
    fireEvent.click(menuItem(openSessionWorktree("wt-pkg"), "在此目录新建会话"));
    expect(onNewSession).toHaveBeenCalledWith({ hostId: "host-1", directory: WT, fromWorktree: true });
    fireEvent.click(menuItem(openSessionWorktree("wt-pkg"), "删除工作树"));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("会话：wt-pkg")).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith(worktreeCleanupChannels.inspect, { hostId: "host-1", repo: REPO, path: WT, sessionCwds: { "wt-pkg": `${WT}/pkg` } });
  });

  it("merges checkout directories into one repo group when its host returns the overview", async () => {
    render(hub({ worktreeState: undefined }));
    await screen.findByText(BRANCH, { selector: ".flat-project-row__branch-text" });
    expect(invoke).toHaveBeenCalledWith(worktreeChannels.overview, { hostId: "host-1", directories: [WT, REPO].sort(), shown: [] });
    expect(document.querySelectorAll(".flat-project-group")).toHaveLength(1);
    expect(rowTitles(projectGroup())).toEqual(["s-wt", "s-main"]);
    expect(row("s-main")).toHaveAttribute("data-worktree-key", MAIN_KEY);
    expect(row("s-wt")).toHaveAttribute("data-worktree-key", WT_KEY);
  });

  it("reveals a waiting session in a collapsed project until the user explicitly folds it again", () => {
    const key = projectKey("host-1", REPO);
    stored.collapsed = [key];
    const sessions = [session("s-main", REPO), session("s-wt", WT, { runtimeState: "working" })];
    const { rerender } = render(hub({}, sessions));
    const toggle = screen.getByRole("button", { name: "app ☁ dev" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const waiting = [...sessions, session("s-ask", WT, { runtimeState: "waiting", attentionType: "permission" })];
    rerender(hub({}, waiting));
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(row("s-ask")).getByRole("img", { name: "等待处理" })).toHaveClass("elo-status-dot--waiting");
    expect(within(row("s-wt")).getByRole("img", { name: "工作中" })).toHaveClass("elo-status-dot--working");
    fireEvent.click(toggle);
    rerender(hub({}, waiting));
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(rowTitles()).toEqual([]);
  });

  it("pins the repository and targets the whole project for cleanup and Bot handoff from its header", () => {
    const onCleanupWorktrees = vi.fn();
    const onHandToBot = vi.fn();
    const props = { onCleanupWorktrees, onHandToBot };
    const { rerender } = render(hub(props));
    fireEvent.click(menuItem(openDirectoryMenu(), "固定"));
    expect(stored.directories).toEqual([{ hostId: "host-1", path: REPO }]);
    rerender(hub(props));
    const menu = openDirectoryMenu();
    expect(menuItem(menu, "取消固定")).toBeEnabled();
    expect(menuItem(menu, "加入工作区看板")).toBeEnabled();
    fireEvent.click(menuItem(menu, "清理 worktree…"));
    expect(onCleanupWorktrees).toHaveBeenCalledWith({ hostId: "host-1", directory: REPO });
    fireEvent.click(menuItem(openDirectoryMenu(), "交给 Bot…"));
    expect(onHandToBot).toHaveBeenCalledWith({
      label: "app",
      sessions: [expect.objectContaining({ id: "s-main" }), expect.objectContaining({ id: "s-wt" })],
    });
  });

  it("reveals hidden checkouts from the header and hides them again from their own row", async () => {
    const { rerender } = render(hub());
    expect(rowTitles()).not.toContain("review");
    const menu = openDirectoryMenu();
    fireEvent.click(within(menu).getByRole("button", { name: "1 个隐藏的 worktree" }));
    fireEvent.click(within(menu).getByRole("button", { name: "显示 review" }));
    expect(stored.shownWorktrees).toEqual([{ hostId: "host-1", path: EXTERNAL }]);
    fireEvent.keyDown(document, { key: "Escape" });
    rerender(hub());
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(worktreeChannels.overview, expect.objectContaining({ shown: [EXTERNAL] })));
    fireEvent.click(menuItem(openEmptyWorktree("review"), "隐藏"));
    expect(stored.shownWorktrees).toBeUndefined();
    rerender(hub());
    expect(rowTitles()).not.toContain("review");
  });

  it("protects the main checkout while offering copy and new session actions for the chosen checkout", () => {
    const onNewSession = vi.fn();
    render(hub({ onNewSession }));
    const mainMenu = openSessionWorktree("s-main", "main");
    // M8: unavailable Delete Worktree is hidden on the main checkout; M7: Remove Project is the last danger item.
    expect(within(mainMenu).queryByRole("menuitem", { name: "删除工作树" })).toBeNull();
    const mainItems = within(mainMenu).getAllByRole("menuitem");
    expect(mainItems.at(-1)).toHaveTextContent("从 ELO 中移除项目");
    expect(mainItems.at(-1)).toHaveClass("uk-menu__item--danger");
    expect(within(mainMenu).queryByRole("menuitem", { name: "隐藏" })).toBeNull();
    fireEvent.click(menuItem(openSubmenu(mainMenu, "复制"), "复制路径"));
    expect(invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: REPO });

    const wtMenu = openSessionWorktree();
    const wtItems = within(wtMenu).getAllByRole("menuitem");
    expect(wtItems.at(-1)).toHaveTextContent("删除工作树");
    expect(wtItems.at(-1)).toHaveClass("uk-menu__item--danger");
    expect(within(wtMenu).queryByRole("menuitem", { name: "从 ELO 中移除项目" })).toBeNull();
    fireEvent.click(menuItem(openSubmenu(wtMenu, "复制"), "复制分支名"));
    expect(invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: BRANCH });

    fireEvent.click(menuItem(openSessionWorktree("s-main", "main"), "在此目录新建会话"));
    expect(onNewSession).toHaveBeenCalledWith({ hostId: "host-1", directory: REPO, fromWorktree: true });
  });

  it("confirms a delete with what would be lost, ends the sessions in it, and says when git kept the branch", async () => {
    const props = { worktreeState: undefined };
    const { rerender } = render(hub(props));
    await screen.findByText(BRANCH, { selector: ".flat-project-row__branch-text" });
    fireEvent.click(menuItem(openSessionWorktree(), "删除工作树"));
    const dialog = await screen.findByRole("dialog", { name: "删除 worktree「moshi/1a2b3c4d」？" });
    rerender(hub({ ...props, sidebarVisible: false }));
    expect(screen.getByRole("dialog", { name: "删除 worktree「moshi/1a2b3c4d」？" })).toBe(dialog);
    rerender(hub(props));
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
    fireEvent.click(menuItem(openSessionWorktree(), "删除工作树"));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("已被 git 锁定（keep me）")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "删除 worktree" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "关闭" })).toBeInTheDocument();
  });

  it.each(["header", "details"])("edits shared directories and setup script from the %s", async (source) => {
    render(hub());
    if (source === "header") {
      fireEvent.click(menuItem(openDirectoryMenu(), "worktree 设置…"));
    } else {
      fireEvent.click(menuItem(openSessionWorktree(), "编辑详情"));
      const details = screen.getByRole("dialog", { name: "编辑工作树详情" });
      fireEvent.click(within(details).getByRole("button", { name: "仓库 Worktree 设置…" }));
    }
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
    fireEvent.click(menuItem(openDirectoryMenu(), "worktree 设置…"));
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
    fireEvent.click(menuItem(openDirectoryMenu(), "worktree 设置…"));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("textbox", { name: /设置脚本/u });
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "保存" })); });
    expect(savedSettings()).toEqual([expect.objectContaining({ machine: "m-a" })]);
    expect(within(dialog).getByRole("alert")).toHaveTextContent("这台主机连到的机器变了，刚才没有保存");
    expect(within(dialog).getByRole("textbox", { name: /共享目录/u })).toHaveValue("vendor");
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "确认并保存" })); });
    expect(savedSettings()).toEqual([
      expect.objectContaining({ machine: "m-a" }),
      expect.objectContaining({ machine: "m-b", sharedDirectories: ["vendor"] }),
    ]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows the inline branch when only the main checkout exists", () => {
    const answer = { ...overview, repos: [{ path: REPO, worktrees: [overview.repos[0].worktrees[0]] }] };
    render(hub({ worktreeState: overviewState(answer) }, [session("s-main", REPO)]));
    expect(rowTitles(projectGroup())).toEqual(["s-main"]);
    expect(within(row("s-main")).getByText("main", { selector: ".flat-project-row__branch-text" })).toBeInTheDocument();
  });

  it("offers repository settings and starts at the checkout when only its main subdirectory has sessions", () => {
    const answer = {
      ...overview,
      directories: { [`${REPO}/src`]: { repo: REPO, worktree: REPO } },
      repos: [{ path: REPO, worktrees: [overview.repos[0].worktrees[0]] }],
    };
    const onNewSession = vi.fn();
    render(hub({ worktreeState: overviewState(answer), onNewSession }, [session("src", `${REPO}/src`)]));
    const menu = openDirectoryMenu();
    expect(menuItem(menu, "worktree 设置…")).toBeInTheDocument();
    fireEvent.click(menuItem(menu, "在这里新建会话"));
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

    const menu = openDirectoryMenu();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(worktreeChannels.settingsGet, { hostId: "host-1", repo: REPO }));
    expect(within(menu).getByRole("menuitemradio", { name: "通过 Worktree 启动" })).toHaveAttribute("aria-checked", "false");
    expect(within(menu).getByRole("menuitemradio", { name: "不通过 Worktree 启动" })).toHaveAttribute("aria-checked", "true");
    expect(within(menu).queryByRole("menuitem", { name: /恢复跟随全局/u })).toBeNull();

    // Quick toggle to worktree preserves sharedDirectories, setupScript and machine.
    await act(async () => {
      fireEvent.click(within(menu).getByRole("menuitemradio", { name: "通过 Worktree 启动" }));
    });
    const baseSettings = {
      hostId: "host-1", repo: REPO, machine: "m-a", sharedDirectories: ["node_modules"], setupScript: "pnpm install\n",
    };
    const worktree = { ...baseSettings, launchMode: "worktree" };
    const direct = { ...baseSettings, launchMode: "direct" };
    expect(savedSettings()).toEqual([worktree]);

    // Reopening shows the project override checked and offers resetting back to global default.
    const reopened = openDirectoryMenu();
    expect(within(reopened).getByRole("menuitemradio", { name: "通过 Worktree 启动" })).toHaveAttribute("aria-checked", "true");
    expect(within(reopened).getByRole("menuitem", { name: "恢复跟随全局（当前目录）" })).toBeInTheDocument();

    // Opening WorktreeSettingsDialog reflects the saved launchMode and can switch to direct.
    fireEvent.click(within(reopened).getByRole("menuitem", { name: "worktree 设置…" }));
    const dialog = await screen.findByRole("dialog", { name: "「app」的 worktree 设置" });
    const select = await within(dialog).findByRole("combobox", { name: /启动方式/u });
    expect(select).toHaveValue("worktree");
    fireEvent.change(select, { target: { value: "direct" } });
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "保存" })); });
    expect(savedSettings()).toEqual([worktree, direct]);

    // Resetting back to global default from the menu omits launchMode.
    openDirectoryMenu();
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "恢复跟随全局（当前目录）" }));
    });
    expect(savedSettings()).toEqual([worktree, direct, baseSettings]);
  });

  it("toggles automatic default shared directories in WorktreeSettingsDialog and preserves opt-out on quick launch-mode switches", async () => {
    let savedDisableAuto = false;
    invoke.mockImplementation(async (channel: string, payload?: any) => {
      if (channel === worktreeChannels.overview) return overview;
      if (channel === worktreeChannels.settingsGet) {
        return {
          hostId: "host-1", repo: REPO, sharedDirectories: [], machine: "m-a",
          ...(savedDisableAuto ? { disableAutoSharedDefaults: true as const } : {}),
        };
      }
      if (channel === worktreeChannels.settingsSave) {
        savedDisableAuto = payload?.disableAutoSharedDefaults === true;
        return {
          ok: true,
          settings: {
            hostId: "host-1", repo: REPO, sharedDirectories: payload.sharedDirectories, machine: "m-a",
            ...(savedDisableAuto ? { disableAutoSharedDefaults: true as const } : {}),
            ...(payload?.launchMode ? { launchMode: payload.launchMode } : {}),
          },
        };
      }
      return undefined;
    });

    render(hub({ worktreeDrivenMode: false }));
    fireEvent.click(menuItem(openDirectoryMenu(), "worktree 设置…"));
    const dialog = await screen.findByRole("dialog", { name: "「app」的 worktree 设置" });
    const checkbox = await within(dialog).findByRole("checkbox", { name: /自动共享主 checkout 已有的 node_modules/u });
    expect(checkbox).toBeChecked();
    fireEvent.click(checkbox);
    expect(checkbox).not.toBeChecked();
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "保存" })); });
    expect(savedSettings()).toEqual([
      { hostId: "host-1", repo: REPO, machine: "m-a", sharedDirectories: [], disableAutoSharedDefaults: true, setupScript: "" },
    ]);

    const menu = openDirectoryMenu();
    await act(async () => {
      fireEvent.click(within(menu).getByRole("menuitemradio", { name: "通过 Worktree 启动" }));
    });
    expect(savedSettings().at(-1)).toEqual({
      hostId: "host-1", repo: REPO, machine: "m-a", sharedDirectories: [], disableAutoSharedDefaults: true, setupScript: "", launchMode: "worktree",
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
      const menu = openDirectoryMenu("app ☁ dev", { clientX: 20, clientY: 380 });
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
    const menu = openDirectoryMenu();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(worktreeChannels.settingsGet, { hostId: "host-1", repo: REPO }));
    expect(within(menu).getByRole("menuitemradio", { name: "通过 Worktree 启动" })).toHaveAttribute("aria-checked", "false");
    expect(within(menu).getByRole("menuitemradio", { name: "不通过 Worktree 启动" })).toHaveAttribute("aria-checked", "true");
    expect(within(menu).queryByRole("menuitem", { name: /恢复跟随全局/u })).toBeNull();
  });

  it("sleeps an occupied checkout and wakes it from the header after its last session exits", async () => {
    const onSleepWorktrees = vi.fn();
    const { rerender } = render(hub({ onSleepWorktrees }));
    const sleepAction = menuItem(openSessionWorktree(), "休眠");
    await act(async () => { fireEvent.click(sleepAction); });
    expect(onSleepWorktrees).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ key: WT_KEY })]);
    expect(stored.sleepingWorktrees).toEqual([WT_KEY]);

    const sessions = [session("s-main", REPO)];
    rerender(hub({ onSleepWorktrees }, sessions));
    expect(rowTitles()).toEqual(["s-main"]);
    fireEvent.click(menuItem(openDirectoryMenu(), `worktree 操作 · ${BRANCH} →`));
    fireEvent.click(menuItem(screen.getByRole("menu", { name: "worktree 操作" }), "唤醒"));
    expect(stored.sleepingWorktrees).toBeUndefined();
    rerender(hub({ onSleepWorktrees }, sessions));
    expect(row(BRANCH)).toHaveAttribute("data-worktree-key", WT_KEY);
  });

  it("marks an empty worktree unread and clears its dot when marked read", () => {
    const sessions = [session("s-main", REPO)];
    const { rerender } = render(hub({}, sessions));
    fireEvent.click(menuItem(openEmptyWorktree(BRANCH), "标为未读"));
    expect(stored.unreadWorktrees).toEqual([WT_KEY]);
    rerender(hub({}, sessions));
    expect(within(row(BRANCH)).getByRole("img", { name: "未读" })).toHaveClass("elo-status-dot--unread");
    fireEvent.click(menuItem(openEmptyWorktree(BRANCH), "标为已读"));
    expect(stored.unreadWorktrees).toBeUndefined();
    rerender(hub({}, sessions));
    expect(row(BRANCH).querySelector(".elo-status-dot")).toBeNull();
  });

  it("acknowledges only unread completions in the chosen checkout", () => {
    const onAcknowledgeSession = vi.fn();
    const sessions = [
      session("s-main", REPO, { runtimeState: "completed" }),
      session("s-wt", WT, { runtimeState: "completed" }),
      session("shell", WT),
    ];
    render(hub({ onAcknowledgeSession, unreadCompletedSessionIds: new Set(["s-main", "s-wt"]) }, sessions));
    fireEvent.click(menuItem(openSessionWorktree(), "标为已读"));
    expect(onAcknowledgeSession).toHaveBeenCalledExactlyOnceWith("s-wt");
  });

  it("persists mute, pin and workflow status in the worktree menu while the row keeps its runtime status", () => {
    const { rerender } = render(hub());
    fireEvent.click(menuItem(openSessionWorktree(), "静音通知"));
    expect(stored.mutedWorktrees).toEqual([WT_KEY]);
    rerender(hub());
    fireEvent.click(menuItem(openSessionWorktree(), "取消静音"));
    expect(stored.mutedWorktrees).toBeUndefined();
    rerender(hub());
    fireEvent.click(menuItem(openSessionWorktree(), "固定"));
    expect(stored.pinnedWorktrees).toEqual([{ hostId: "host-1", path: WT }]);
    rerender(hub());
    const menu = openSessionWorktree();
    expect(menuItem(menu, "取消固定")).toBeEnabled();
    const status = openSubmenu(menu, "移至状态");
    fireEvent.click(within(status).getByRole("menuitemradio", { name: "待评审" }));
    expect(stored.worktreeStatuses?.[WT_KEY]).toBe("review");
    rerender(hub());
    expect(within(row("s-wt")).getByRole("img", { name: "工作中" })).toHaveClass("elo-status-dot--working");
    const reopened = openSubmenu(openSessionWorktree(), "移至状态");
    expect(within(reopened).getByRole("menuitemradio", { name: "待评审" })).toBeChecked();
  });

  it("uses the edited checkout alias for Bot handoff and deletion while retaining the branch and session title", async () => {
    const onHandToBot = vi.fn();
    const { rerender } = render(hub({ onHandToBot }));
    fireEvent.click(menuItem(openSessionWorktree(), "编辑详情"));
    const dialog = screen.getByRole("dialog", { name: "编辑工作树详情" });
    expect(within(dialog).getByText(WT)).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("显示名称（别名）"), { target: { value: "支付重构" } });
    fireEvent.change(within(dialog).getByLabelText("备注 / 说明"), { target: { value: "等待联调" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(stored.worktreeDetails?.[WT_KEY]).toEqual({ title: "支付重构", notes: "等待联调" });
    rerender(hub({ onHandToBot }));
    expect(within(row("s-wt")).getByText(BRANCH, { selector: ".flat-project-row__branch-text" })).toBeInTheDocument();
    fireEvent.click(menuItem(openSessionWorktree("s-wt", "支付重构"), "交给 Bot…"));
    expect(onHandToBot).toHaveBeenCalledWith({ label: "支付重构", sessions: [expect.objectContaining({ id: "s-wt" })] });
    fireEvent.click(menuItem(openSessionMenu("s-wt"), "删除会话和工作树"));
    const deletion = screen.getByRole("dialog", { name: "删除 worktree「支付重构」？" });
    expect(await within(deletion).findByText("删除后会丢失：")).toBeInTheDocument();
  });

  it("labels the local project and opens its linked checkout in Finder", () => {
    const local = host([session("s-wt", WT)]);
    local.host = { ...local.host, address: "localhost", username: "me" };
    render(hub({ hosts: [local], localUser: "me" }));
    expect(rowTitles(projectGroup("app · local"))).toEqual(["s-wt"]);
    fireEvent.click(menuItem(openSubmenu(openSessionWorktree(), "打开于"), "访达"));
    expect(invoke).toHaveBeenCalledWith(worktreeChannels.openIn, { hostId: "host-1", path: WT, target: "finder" });
  });

  it("links a parent without nesting rows, opens the parent session and sleeps its descendants", async () => {
    const props = { onSelectSession: vi.fn(), onSleepWorktrees: vi.fn() };
    const { rerender } = render(hub(props));
    fireEvent.click(menuItem(openSubmenu(openSessionWorktree(), "父级与子级"), "设为子项"));
    const dialog = screen.getByRole("dialog", { name: "选择父工作树" });
    fireEvent.click(within(dialog).getByLabelText(/main/u));
    fireEvent.click(within(dialog).getByRole("button", { name: "确定" }));
    expect(stored.worktreeParents?.[WT_KEY]).toBe(MAIN_KEY);
    rerender(hub(props));
    expect(row("s-wt").parentElement).toBe(row("s-main").parentElement);
    fireEvent.click(menuItem(openSubmenu(openSessionWorktree(), "父级与子级"), "打开父工作树"));
    expect(props.onSelectSession).toHaveBeenCalledWith(expect.objectContaining({ id: "s-main" }));

    // M10: 2 sleep options are flattened directly in the end zone instead of a 2-item submenu.
    const mainMenu = openSessionWorktree("s-main", "main");
    await act(async () => { fireEvent.click(menuItem(mainMenu, "休眠所有子工作树 (1)")); });
    expect(props.onSleepWorktrees).toHaveBeenCalledWith([
      expect.objectContaining({ key: MAIN_KEY }), expect.objectContaining({ key: WT_KEY }),
    ]);
    expect(stored.sleepingWorktrees).toEqual([MAIN_KEY, WT_KEY]);
  });

  it("creates a project group, starts a child worktree and offers removal from the main checkout", () => {
    const props = { onRemoveProject: vi.fn(), onNewSession: vi.fn() };
    const { rerender } = render(hub(props));
    const main = () => openSessionWorktree("s-main", "main");
    fireEvent.click(menuItem(openSubmenu(main(), "项目组"), "新建项目组"));
    const dialog = screen.getByRole("dialog", { name: "新建项目组" });
    fireEvent.change(within(dialog).getByLabelText("项目组名称"), { target: { value: "核心业务" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建并加入" }));
    const groupId = stored.worktreeGroups?.[projectKey("host-1", REPO)];
    expect(groupId).toBeDefined();
    expect(stored.folders).toContainEqual(expect.objectContaining({ id: groupId, name: "核心业务" }));
    for (const groupBy of ["none", "status"] as const) {
      stored.sidebarViewSettings = { groupBy };
      rerender(hub(props));
      expect(rowTitles(screen.getByRole("region", { name: "核心业务" }))).toEqual(["s-wt", "s-main"]);
      expect(document.querySelector(".flat-project-group__header")).toBeNull();
    }
    stored.sidebarViewSettings = { groupBy: "project" };
    rerender(hub(props));
    expect(rowTitles(projectGroup())).toEqual(["s-wt", "s-main"]);
    fireEvent.click(menuItem(openSubmenu(main(), "父级与子级"), "新建子工作树"));
    expect(props.onNewSession).toHaveBeenCalledWith({
      hostId: "host-1", directory: REPO, parentWorktreeKey: MAIN_KEY, forceWorktree: true,
    });
    fireEvent.click(menuItem(main(), "从 ELO 中移除项目"));
    expect(props.onRemoveProject).toHaveBeenCalledWith(expect.objectContaining({
      hostId: "host-1", repo: REPO, worktreePaths: expect.arrayContaining([REPO, WT, EXTERNAL]),
    }));
  });

  it("wakes and reads a checkout on session selection without changing unrelated project state", () => {
    const other = worktreeKey("host-1", EXTERNAL);
    stored.sleepingWorktrees = [WT_KEY, other];
    stored.unreadWorktrees = [WT_KEY, other];
    stored.collapsed = [projectKey("host-1", "/srv/other")];
    const before = stored;
    const onSelectSession = vi.fn();
    render(hub({ onSelectSession }));
    fireEvent.click(row("s-wt"));
    expect(onSelectSession).toHaveBeenCalledWith(expect.objectContaining({ id: "s-wt" }));
    expect(stored).toEqual({ ...before, sleepingWorktrees: [other], unreadWorktrees: [other] });
  });

  it("does not mark worktree sleeping if teardown rejects or if Wake supersedes pending Sleep", async () => {
    const failingSleep = vi.fn(async () => { throw new Error("teardown failed"); });
    const { rerender } = render(hub({ onSleepWorktrees: failingSleep }));
    const sleepAction = menuItem(openSessionWorktree(), "休眠");
    await act(async () => { fireEvent.click(sleepAction); });
    expect(failingSleep).toHaveBeenCalledTimes(1);
    expect(stored.sleepingWorktrees).toBeUndefined();

    let resolveSleep!: () => void;
    const pendingSleep = vi.fn(() => new Promise<void>((resolve) => { resolveSleep = resolve; }));
    rerender(hub({ onSleepWorktrees: pendingSleep }));
    fireEvent.click(menuItem(openSessionWorktree(), "休眠"));
    expect(pendingSleep).toHaveBeenCalledTimes(1);
    expect(stored.sleepingWorktrees).toBeUndefined();

    stored = { ...stored, sleepingWorktrees: [WT_KEY] };
    rerender(hub({ onSleepWorktrees: pendingSleep }));
    fireEvent.click(menuItem(openSessionWorktree(), "唤醒"));
    expect(stored.sleepingWorktrees).toBeUndefined();

    await act(async () => {
      resolveSleep();
      await Promise.resolve();
    });
    expect(stored.sleepingWorktrees).toBeUndefined();
  });

  it("preserves newly hovered adjacent submenu and supports ArrowRight / ArrowLeft / Escape keyboard navigation", () => {
    render(hub());
    const rootMenu = openSessionWorktree();

    // M16: hover opens submenu after 100ms intent delay and cleanly switches to adjacent submenu.
    vi.useFakeTimers();
    try {
      const statusSub = within(rootMenu).getByRole("menuitem", { name: "移至状态" }).parentElement!;
      const copySub = within(rootMenu).getByRole("menuitem", { name: "复制" }).parentElement!;
      fireEvent.mouseEnter(statusSub, { clientX: 50, clientY: 50 });
      expect(screen.queryByRole("menu", { name: "移至状态" })).toBeNull();
      act(() => { vi.advanceTimersByTime(100); });
      expect(screen.getByRole("menu", { name: "移至状态" })).toBeInTheDocument();
      fireEvent.mouseEnter(copySub, { clientX: 50, clientY: 120 });
      act(() => { vi.advanceTimersByTime(300); });
      expect(screen.getByRole("menu", { name: "复制" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }

    // Keyboard navigation: ArrowRight opens submenu & focuses first enabled item; ArrowLeft closes only submenu & returns focus to trigger.
    const copyTrigger = within(rootMenu).getByRole("menuitem", { name: "复制" });
    copyTrigger.focus();
    fireEvent.keyDown(copyTrigger, { key: "ArrowRight" });
    const copyMenu = screen.getByRole("menu", { name: "复制" });
    const firstItem = within(copyMenu).getByRole("menuitem", { name: "复制路径" });
    expect(document.activeElement).toBe(firstItem);

    fireEvent.keyDown(firstItem, { key: "ArrowLeft" });
    expect(screen.queryByRole("menu", { name: "复制" })).toBeNull();
    expect(screen.getByRole("menu", { name: "worktree 操作" })).toBeInTheDocument();
    expect(document.activeElement).toBe(copyTrigger);

    // Escape closes only the open submenu first, keeping root menu open; second Escape closes root menu.
    fireEvent.keyDown(copyTrigger, { key: "ArrowRight" });
    const reopenedSub = screen.getByRole("menu", { name: "复制" });
    fireEvent.keyDown(within(reopenedSub).getByRole("menuitem", { name: "复制路径" }), { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "复制" })).toBeNull();
    expect(screen.getByRole("menu", { name: "worktree 操作" })).toBeInTheDocument();
    expect(document.activeElement).toBe(copyTrigger);
    fireEvent.keyDown(copyTrigger, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "worktree 操作" })).toBeNull();
  });
});

it("reorders mixed rows only in their checkout, highlights a split tab for its focused pane and appends new sessions", () => {
  const list = [session("s-main", REPO), session("tab", WT), session("pane", `${WT}/sub`), session("second", WT)];
  const chat = { id: "c", hostId: "host-1", cwd: WT, agent: "codex" as const, title: "conversation", status: "idle" as const, createdAt: "2026-11-20T00:00:00Z" };
  const key = projectKey("host-1", WT);
  stored.sidebarViewSettings = { sortBy: "manual" };
  stored.sessionOrders = { [key]: ["chat:c", "session:second", "session:tab"] };
  const props = {
    chats: { list: [chat], onSelect: vi.fn(), onEnd: vi.fn(), onDelete: vi.fn() },
    paneParents: { pane: "tab" }, focusedPaneId: "pane",
  };
  const { rerender } = render(hub(props, list));
  expect(rowTitles()).toEqual(["s-main", "conversation", "second", "tab"]);
  expect(row("tab")).toHaveAttribute("aria-current", "true");
  expect(within(openSessionMenu("s-main")).queryByRole("menuitem", { name: "下移" })).toBeNull();

  fireEvent.contextMenu(row("conversation"));
  const chatMenu = screen.getByRole("menu", { name: "聊天操作" });
  expect(within(chatMenu).queryByRole("menuitem", { name: "上移" })).toBeNull();
  fireEvent.click(menuItem(chatMenu, "下移"));
  expect(stored.sessionOrders).toEqual({ [key]: ["session:second", "chat:c", "session:tab"] });
  rerender(hub(props, [...list, session("new", WT)]));
  expect(rowTitles()).toEqual(["s-main", "second", "conversation", "tab", "new"]);
  fireEvent.contextMenu(row("conversation"));
  fireEvent.click(menuItem(screen.getByRole("menu", { name: "聊天操作" }), "上移"));
  rerender(hub(props, list));
  expect(rowTitles()).toEqual(["s-main", "conversation", "second", "tab"]);
});

describe("flat row deletion", () => {
  it("offers combined session+worktree delete for a sole linked-worktree session, keeps session-only delete, and dismisses unused menus", () => {
    const onDeleteSession = vi.fn();
    render(hub({ onDeleteSession }));
    const main = openSessionMenu("s-main");
    expect(within(main).queryByRole("menuitem", { name: "删除所属工作树…" })).toBeNull();
    expect(within(main).queryByRole("menuitem", { name: "删除会话和工作树" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    openSessionMenu("s-wt");
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onDeleteSession).not.toHaveBeenCalled();

    const wtMenu = openSessionMenu("s-wt");
    expect(within(wtMenu).getByRole("menuitem", { name: "删除会话和工作树" })).toBeInTheDocument();
    fireEvent.click(menuItem(wtMenu, "仅删除会话"));
    expect(onDeleteSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "s-wt" }));
    expect(invoke).not.toHaveBeenCalledWith(worktreeCleanupChannels.inspect, expect.anything());
  });

  it("reviews deletion of a linked checkout directly from its empty row", async () => {
    const empty = candidate({ running: { sessions: [], tmux: [], stoppedChats: 0 } });
    invoke.mockImplementation(async (channel) => channel === worktreeCleanupChannels.inspect ? empty : undefined);
    render(hub({}, [session("s-main", REPO)]));
    fireEvent.click(menuItem(openEmptyWorktree(BRANCH), "删除工作树"));
    const dialog = await screen.findByRole("dialog", { name: `删除 worktree「${BRANCH}」？` });
    expect(await within(dialog).findByText(/2 个未提交的更改会丢失/)).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith(worktreeCleanupChannels.inspect, { hostId: "host-1", repo: REPO, path: WT, sessionCwds: {} });
    expect(invoke).not.toHaveBeenCalledWith(worktreeCleanupChannels.remove, expect.anything());
  });

  it("deletes a stopped chat in the main checkout without deleting the checkout", () => {
    const onDelete = vi.fn();
    const chat = { id: "main-chat", hostId: "host-1", cwd: REPO, agent: "codex" as const, title: "Main chat", createdAt: "2026-11-30T00:00:00Z", status: "stopped" as const };
    render(hub({ chats: { list: [chat], onSelect: vi.fn(), onEnd: vi.fn(), onDelete } }));
    fireEvent.contextMenu(row("Main chat"));
    const menu = screen.getByRole("menu", { name: "聊天操作" });
    expect(within(menu).queryByRole("menuitem", { name: "结束" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "删除聊天和工作树" })).toBeNull();
    fireEvent.click(menuItem(menu, "删除"));
    expect(onDelete).toHaveBeenCalledExactlyOnceWith(chat);
    expect(invoke).not.toHaveBeenCalledWith(worktreeCleanupChannels.inspect, expect.anything());
  });

  it("deletes both a sole stopped chat and its linked worktree by default, while keeping chat-only delete", async () => {
    const onDelete = vi.fn();
    const chat = { id: "wt-chat", hostId: "host-1", cwd: WT, agent: "codex" as const, title: "WT chat", createdAt: "2026-11-30T00:00:00Z", status: "stopped" as const };
    const worktreeState = { ...overviewState(overview), forgetWorktree: vi.fn() };
    invoke.mockImplementation(async (channel: string) => {
      if (channel === worktreeChannels.overview) return overview;
      if (channel === worktreeCleanupChannels.inspect) return { ...cleanCandidate(), running: { sessions: [], tmux: [], stoppedChats: 1 } };
      if (channel === worktreeCleanupChannels.remove) return { id: "c1", ok: true, endedSessions: [], removedChats: ["wt-chat"], branch: { name: BRANCH, outcome: "deleted" } };
      return undefined;
    });
    render(hub({ confirmDeleteWorktree: false, worktreeState, chats: { list: [chat], onSelect: vi.fn(), onEnd: vi.fn(), onDelete } }, [session("s-main", REPO)]));

    fireEvent.contextMenu(row("WT chat"));
    const menu = screen.getByRole("menu", { name: "聊天操作" });
    expect(within(menu).getByRole("menuitem", { name: "仅删除聊天" })).toBeInTheDocument();
    fireEvent.click(menuItem(menu, "删除聊天和工作树"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(worktreeCleanupChannels.remove, expect.objectContaining({ token: "t1", acknowledged: true })));
    expect(worktreeState.forgetWorktree).toHaveBeenCalledExactlyOnceWith("host-1", WT);
    expect(worktreeState.refresh).toHaveBeenCalledExactlyOnceWith("host-1");
    expect(onDelete).not.toHaveBeenCalled();

    fireEvent.contextMenu(row("WT chat"));
    fireEvent.click(menuItem(screen.getByRole("menu", { name: "聊天操作" }), "仅删除聊天"));
    expect(onDelete).toHaveBeenCalledExactlyOnceWith(chat);
  });

  it("keeps individual delete separate from worktree delete when multiple conversations share a linked worktree", () => {
    const onDeleteSession = vi.fn();
    const onDelete = vi.fn();
    const chat = { id: "wt-chat", hostId: "host-1", cwd: WT, agent: "codex" as const, title: "WT chat", createdAt: "2026-11-30T00:00:00Z", status: "idle" as const };
    render(hub({ onDeleteSession, chats: { list: [chat], onSelect: vi.fn(), onEnd: vi.fn(), onDelete } }));

    const sessionMenu = openSessionMenu("s-wt");
    expect(within(sessionMenu).queryByRole("menuitem", { name: "删除会话和工作树" })).toBeNull();
    expect(within(sessionMenu).getByRole("menuitem", { name: "删除会话" })).toBeInTheDocument();
    expect(within(sessionMenu).getByRole("menuitem", { name: "删除所属工作树…" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });

    fireEvent.contextMenu(row("WT chat"));
    const chatMenu = screen.getByRole("menu", { name: "聊天操作" });
    expect(within(chatMenu).queryByRole("menuitem", { name: "删除聊天和工作树" })).toBeNull();
    expect(within(chatMenu).getByRole("menuitem", { name: "删除" })).toBeInTheDocument();
    expect(within(chatMenu).getByRole("menuitem", { name: "删除所属工作树…" })).toBeInTheDocument();
  });

  it("silently removes clean worktrees with confirmations off and still reports kept branches", async () => {
    const baseInvoke = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (channel, payload) =>
      channel === worktreeCleanupChannels.inspect ? cleanCandidate() : baseInvoke(channel, payload));
    render(hub({ confirmDeleteWorktree: false }));
    fireEvent.click(menuItem(openSessionWorktree(), "删除工作树"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(worktreeCleanupChannels.remove, expect.objectContaining({ acknowledged: true, endSessions: true, deleteBranch: true })));
    expect(await screen.findByText(/分支 moshi\/1a2b3c4d 保留了/)).toBeInTheDocument();
  });

  it("does not reopen review or forget a quick deletion on acceptance", async () => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === worktreeChannels.overview) return overview;
      if (channel === worktreeCleanupChannels.inspect) return cleanCandidate();
      if (channel === worktreeCleanupChannels.remove) return { id: "c1", accepted: true, operationId: "op" };
      return undefined;
    });
    const jobs = new WorktreeJobs(vi.fn(), vi.fn());
    const onWorktreeDeleted = vi.fn();
    render(<WorktreeJobsContext.Provider value={jobs}>{hub({ confirmDeleteWorktree: false, onWorktreeDeleted })}</WorktreeJobsContext.Provider>);
    fireEvent.click(menuItem(openSessionWorktree(), "删除工作树"));
    await screen.findByText("正在删除…");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onWorktreeDeleted).not.toHaveBeenCalled();
    expect(jobs.snapshot().get(WT_KEY)?.operationId).toBe("op");
  });

  it("opens explicit review for dirty worktrees even when confirmations are off", async () => {
    render(hub({ confirmDeleteWorktree: false }));
    fireEvent.click(menuItem(openSessionWorktree(), "删除工作树"));
    expect(await screen.findByRole("dialog")).toHaveTextContent("删除 worktree");
    expect(await screen.findByText(/2 个未提交的更改会丢失/)).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalledWith(worktreeCleanupChannels.remove, expect.anything());
  });

  it("silently deletes a clean owning worktree from the session menu and refreshes metadata", async () => {
    stored.pinnedWorktrees = [{ hostId: "host-1", path: WT }];
    invoke.mockImplementation(async (channel: string) => {
      if (channel === worktreeChannels.overview) return overview;
      if (channel === worktreeCleanupChannels.inspect) return cleanCandidate();
      if (channel === worktreeCleanupChannels.remove) return { id: "c1", ok: true, endedSessions: ["s-wt"], branch: { name: "topic", outcome: "deleted" } };
      return undefined;
    });
    const worktreeState = { ...overviewState(overview), forgetWorktree: vi.fn() };
    render(hub({ confirmDeleteWorktree: false, worktreeState }));
    fireEvent.click(menuItem(openSessionMenu("s-wt"), "删除会话和工作树"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(worktreeCleanupChannels.remove, expect.objectContaining({ token: "t1", acknowledged: true })));
    await waitFor(() => expect(stored.pinnedWorktrees).toBeUndefined());
    expect(worktreeState.forgetWorktree).toHaveBeenCalledExactlyOnceWith("host-1", WT);
    expect(worktreeState.refresh).toHaveBeenCalledExactlyOnceWith("host-1");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("sidebar view settings", () => {
  it("filters identical repository groups by host and restores both when reset", () => {
    const props = sameRepoHosts();
    const { rerender } = render(hub(props));
    const trigger = screen.getByRole("button", { name: "侧栏视图设置" });
    expect(trigger.nextElementSibling?.querySelector("button")?.getAttribute("aria-label")).toContain("查看收件箱");
    expect(trigger.querySelector(".sidebar-view-trigger__dot")).toBeNull();
    fireEvent.click(trigger);
    const panel = within(screen.getByRole("dialog", { name: "侧栏视图设置" }));
    fireEvent.click(panel.getByText("主机", { selector: "summary" }));
    fireEvent.click(panel.getByRole("checkbox", { name: "host-b" }));
    expect(stored.sidebarViewSettings).toEqual({ hostIds: ["host-2"] });
    rerender(hub(props));
    expect(trigger.querySelector(".sidebar-view-trigger__dot")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "app ☁ host-a" })).toBeNull();
    expect(rowTitles()).toEqual(["build-host-b", BRANCH]);
    expect(row(BRANCH, projectGroup("app ☁ host-b"))).toHaveAttribute("data-worktree-key", worktreeKey("host-2", WT));

    fireEvent.click(panel.getByRole("button", { name: "重置筛选" }));
    expect(stored.sidebarViewSettings).toBeUndefined();
    rerender(hub(props));
    expect(trigger.querySelector(".sidebar-view-trigger__dot")).toBeNull();
    expect(rowTitles(projectGroup("app ☁ host-a"))).toEqual(["build-host-a", BRANCH]);
    expect(rowTitles(projectGroup("app ☁ host-b"))).toEqual(["build-host-b", BRANCH]);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveFocus();
  });

  it("separates status by checkout, preserving the main rows when its label is hidden", () => {
    stored.worktreeStatuses = { [MAIN_KEY]: "review", [WT_KEY]: "todo" };
    stored.sidebarViewSettings = { groupBy: "status" };
    const { rerender } = render(hub());
    expect(row("s-main").parentElement).toHaveTextContent("In review");
    expect(row("s-wt").parentElement).toHaveTextContent("Todo");
    expect(within(row("s-main")).getByLabelText("主 checkout")).toBeVisible();
    stored.sidebarViewSettings = { groupBy: "status", hideMainCheckout: true };
    rerender(hub());
    expect(row("s-main").parentElement).toHaveTextContent("In review");
    expect(within(row("s-main")).queryByText("main", { selector: ".flat-project-row__branch-text" })).toBeNull();
    expect(within(row("s-wt")).getByText(BRANCH, { selector: ".flat-project-row__branch-text" })).toBeVisible();
    stored.sidebarViewSettings = { groupBy: "none" };
    rerender(hub());
    expect(rowTitles()).toEqual(["s-wt", "s-main"]);
    expect(document.querySelector(".sidebar-status-group__header, .flat-project-group__header")).toBeNull();
  });

  it("filters sleeping worktrees without losing main sessions or structured chats", () => {
    stored.sleepingWorktrees = [WT_KEY];
    const chat = { id: "main-chat", hostId: "host-1", cwd: REPO, agent: "codex" as const, title: "Main chat", createdAt: "2026-11-30T00:00:00Z", status: "working" as const };
    const props = { chats: { list: [chat], onSelect: vi.fn(), onEnd: vi.fn(), onDelete: vi.fn() } };
    const { rerender } = render(hub(props));
    expect(rowTitles(projectGroup())).toEqual(["Main chat", "s-wt", "s-main"]);
    fireEvent.click(screen.getByRole("button", { name: "侧栏视图设置" }));
    fireEvent.click(screen.getByRole("switch", { name: "隐藏默认分支" }));
    rerender(hub(props));
    expect(stored.sidebarViewSettings).toEqual({ hideMainCheckout: true });
    expect(within(row("Main chat")).queryByText("main", { selector: ".flat-project-row__branch-text" })).toBeNull();
    expect(row("s-main").querySelector(".flat-project-row__main")).toBeNull();
    expect(within(row("s-main")).getByLabelText("有未提交的改动")).toBeVisible();
    expect(within(row("s-wt")).getByText(BRANCH, { selector: ".flat-project-row__branch-text" })).toBeVisible();
    expect(within(row("Main chat")).getByRole("img", { name: "工作中" })).toHaveClass("elo-status-dot--working");
    const showWorktrees = screen.getByRole("switch", { name: "显示 Worktree" });
    expect(showWorktrees).toBeChecked();
    fireEvent.click(showWorktrees);
    rerender(hub(props));
    expect(stored.sidebarViewSettings).toEqual({ hideMainCheckout: true, hideWorktrees: true });
    expect(within(row("s-wt")).queryByText(BRANCH, { selector: ".flat-project-row__branch-text" })).toBeNull();
    expect(within(row("s-main")).queryByLabelText("有未提交的改动")).toBeNull();
    expect(within(row("Main chat")).getByRole("img", { name: "工作中" })).toHaveClass("elo-status-dot--working");
    fireEvent.click(showWorktrees);
    rerender(hub(props));
    expect(within(row("s-wt")).getByText(BRANCH, { selector: ".flat-project-row__branch-text" })).toBeVisible();
    fireEvent.click(screen.getByRole("switch", { name: "隐藏休眠项" }));
    rerender(hub(props));
    expect(rowTitles(projectGroup())).toEqual(["Main chat", "s-main"]);
    expect(stored.sleepingWorktrees).toEqual([WT_KEY]);
    fireEvent.click(screen.getByRole("switch", { name: "隐藏休眠项" }));
    rerender(hub(props));
    expect(row("s-wt")).toHaveAttribute("data-worktree-key", WT_KEY);
  });

  it("hides the hidden-worktrees entry in the directory menu", () => {
    const { rerender } = render(hub());
    const trigger = screen.getByRole("button", { name: "侧栏视图设置" });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("switch", { name: "隐藏「隐藏的 worktree」入口" }));
    expect(stored.sidebarViewSettings).toEqual({ hideHiddenWorktreesSection: true });
    rerender(hub());
    fireEvent.click(trigger);
    const menu = openDirectoryMenu();
    expect(within(menu).queryByRole("button", { name: "1 个隐藏的 worktree" })).toBeNull();
    expect(menuItem(menu, "worktree 设置…")).toBeEnabled();
  });

  it("filters stale empty worktrees by age and restores them when the threshold is turned off", () => {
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
    const props = { worktreeState: overviewState(withEmptyOverview) };
    const { rerender } = render(hub(props));
    expect(rowTitles()).toContain("feat/stale-empty");
    expect(rowTitles()).toContain("feat/fresh-empty");
    fireEvent.click(screen.getByRole("button", { name: "侧栏视图设置" }));
    const age = within(screen.getByRole("group", { name: "折叠久未用的空 worktree" }));
    fireEvent.click(age.getByRole("button", { name: "7天" }));
    expect(stored.sidebarViewSettings).toEqual({ hideEmptyWorktreesDays: 7 });
    rerender(hub(props));
    expect(rowTitles()).not.toContain("feat/stale-empty");
    expect(rowTitles()).toContain("feat/fresh-empty");
    expect(row("s-wt")).toHaveAttribute("data-worktree-key", WT_KEY);
    fireEvent.click(age.getByRole("button", { name: "关闭" }));
    rerender(hub(props));
    expect(row("feat/stale-empty")).toHaveAttribute("data-worktree-key", worktreeKey("host-1", stalePath));
  });
});
