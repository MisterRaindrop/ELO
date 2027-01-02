// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { WorktreeJobs, WorktreeJobsContext } from "../cleanup/worktree-jobs";
import { candidate } from "../cleanup/worktree-cleanup-fixtures";
import { useState, type ComponentProps } from "react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ipcChannels, type HostSnapshot, type SessionRecord, type SidebarProjectsState } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { worktreeCleanupChannels, type WorktreeCleanupCandidate } from "../../../shared/worktree-cleanup";
import { DEFAULT_WORKSPACE_STATUSES, MAX_WORKSPACE_STATUSES, worktreeChannels, type WorktreeEntry, type WorktreeOverview } from "../../../shared/worktrees";
import { projectKey } from "../session/projects";
import { worktreeKey } from "../session/worktree-groups";
import { chatBoardKey, sessionBoardKey } from "./board-projection";
import { endSidebarWorktreeDrag, startSidebarWorktreeDrag, WORKTREE_DRAG_MIME } from "./sidebar-drag-bridge";
import { WorkspaceBoard } from "./WorkspaceBoard";
import { BoardDropGeometry, getCardDropTarget, resolveCardDropIndexFromRects, resolveCardDropIndicatorY } from "./use-board-pointer-drag";

afterEach(() => {
  endSidebarWorktreeDrag();
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const REPO = "/Users/me/orca";
const WT_A = "/Users/me/.moshi/worktrees/orca-aaa";
const WT_B = "/Users/me/.moshi/worktrees/orca-salmon";
const keyA = worktreeKey("local", WT_A);
const keyB = worktreeKey("local", WT_B);
const keyMain = worktreeKey("local", REPO);
const boardRepoKey = projectKey("local", REPO);
const populatedBoardProjects: SidebarProjectsState = {
  directories: [],
  expanded: [],
  workspaceBoardKeys: [keyA, keyB, keyMain],
};

const makeSession = (id: string, cwd: string, extra: Partial<SessionRecord> = {}): SessionRecord => ({
  id,
  provider: "tmux",
  hostId: "local",
  remoteSessionId: id,
  tmuxPane: id,
  displayName: id,
  runtimeState: "completed",
  cwd,
  agentType: "claude",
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

const host: HostSnapshot = {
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
  sessions: [
    makeSession("claude-1", WT_A, { displayName: "Claude" }),
    makeSession("claude-2", WT_B, { displayName: "Salmon Agent" }),
  ],
};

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
      makeEntry(WT_A, { branch: "aaa" }),
      makeEntry(WT_B, { branch: "salmon" }),
    ],
  }],
  checkedAt: 1,
};

function mockRect(el: Element, rect: Partial<DOMRect>): void {
  const full: DOMRect = {
    x: rect.left ?? 0,
    y: rect.top ?? 0,
    left: rect.left ?? 0,
    top: rect.top ?? 0,
    width: rect.width ?? 300,
    height: rect.height ?? 500,
    right: (rect.left ?? 0) + (rect.width ?? 300),
    bottom: (rect.top ?? 0) + (rect.height ?? 500),
    toJSON: () => ({}),
  };
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue(full);
}

function dispatchPointer(
  target: EventTarget,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  init: MouseEventInit & { pointerId: number; clientX: number; clientY: number },
): void {
  const event = new MouseEvent(type, {
    ...init,
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    clientX: init.clientX,
    clientY: init.clientY,
  });
  Object.defineProperty(event, "pointerId", { value: init.pointerId });
  Object.defineProperty(event, "pointerType", { value: "mouse" });
  act(() => {
    target.dispatchEvent(event);
  });
}

describe("WorkspaceBoard", () => {
  it("renders default status columns, search filtering, status customization, and create button", () => {
    let projects = populatedBoardProjects;
    const onNewSession = vi.fn();
    const onClose = vi.fn();
    const onOpenSession = vi.fn();

    const renderBoard = () => (
      <WorkspaceBoard
        open
        language="zh-CN"
        hosts={[host]}
        localUser="me"
        projects={projects}
        chats={[]}
        overviews={{ local: overview }}
        paneParents={{}}
        where={{}}
        connectedSessionIds={new Set(["claude-1"])}
        unreadCompletedSessionIds={new Set()}
        onProjectsChange={(next) => { projects = next; }}
        onOpenSession={onOpenSession}
        onOpenChat={vi.fn()}
        onNewSession={onNewSession}
        onClose={onClose}
      />
    );

    const { rerender } = render(renderBoard());

    expect(screen.getByRole("heading", { name: "工作区看板" })).toBeVisible();
    expect(screen.getByTestId("board-close")).toHaveAccessibleName("收起工作区看板");
    expect(screen.getByRole("region", { name: "Todo" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "In progress" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "In review" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Done" })).toBeInTheDocument();

    // All three worktrees default to In progress
    const inProgress = screen.getByRole("region", { name: "In progress" });
    expect(within(inProgress).getByText("aaa")).toBeInTheDocument();
    expect(within(inProgress).getByText("salmon")).toBeInTheDocument();
    expect(within(inProgress).getByText("main")).toBeInTheDocument();

    // Live search filters cards and shows match count in both search bar and lane header
    const searchInput = screen.getByPlaceholderText("搜索工作区");
    fireEvent.change(searchInput, { target: { value: "salmon" } });
    expect(within(inProgress).getByText("salmon")).toBeInTheDocument();
    expect(within(inProgress).queryByText("aaa")).toBeNull();
    expect(screen.getAllByText("1 / 3")).toHaveLength(2);

    // Escape clears query first
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(searchInput).toHaveValue("");
    expect(within(inProgress).getByText("aaa")).toBeInTheDocument();

    // Add a custom status via Board Settings menu, rename it, and remove it
    fireEvent.click(screen.getByRole("button", { name: "工作区看板设置" }));
    fireEvent.click(screen.getByRole("button", { name: "添加状态" }));
    rerender(renderBoard());
    expect(screen.getByRole("region", { name: "状态 5" })).toBeInTheDocument();
    const renameInput = screen.getByDisplayValue("状态 5");
    fireEvent.change(renameInput, { target: { value: "QA" } });
    fireEvent.blur(renameInput);
    rerender(renderBoard());
    expect(screen.getByRole("region", { name: "QA" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "删除状态: QA" }));
    rerender(renderBoard());
    expect(screen.queryByRole("region", { name: "QA" })).toBeNull();

    // Click + in Todo lane calls onNewSession with initialWorktreeStatus: "todo" (without calling onClose and cancelling NewSessionPage)
    const todoLane = screen.getByRole("region", { name: "Todo" });
    const addButtons = within(todoLane).getAllByRole("button", { name: "在「Todo」中新建工作区" });
    fireEvent.click(addButtons[0]!);
    expect(onNewSession).toHaveBeenCalledWith(expect.objectContaining({
      initialWorktreeStatus: "todo",
      forceWorktree: true,
    }));
    expect(onClose).not.toHaveBeenCalled();

    // Clicking nested session row opens that session directly without re-triggering onClose
    fireEvent.click(screen.getByRole("button", { name: /Claude/ }));
    expect(onOpenSession).toHaveBeenCalledWith(expect.objectContaining({ id: "claude-1" }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("supports pointer dragging cards across lanes, onto the pin target, and sidebar native drops", () => {
    let projects = populatedBoardProjects;

    const renderBoard = () => (
      <WorkspaceBoard
        open
        language="zh-CN"
        hosts={[host]}
        localUser="me"
        projects={projects}
        chats={[]}
        overviews={{ local: overview }}
        paneParents={{}}
        where={{}}
        connectedSessionIds={new Set()}
        unreadCompletedSessionIds={new Set()}
        onProjectsChange={(next) => { projects = next; }}
        onOpenSession={vi.fn()}
        onOpenChat={vi.fn()}
        onNewSession={vi.fn()}
        onClose={vi.fn()}
      />
    );

    const { rerender, container } = render(renderBoard());
    const inProgressLane = screen.getByRole("region", { name: "In progress" });
    const inReviewLane = screen.getByRole("region", { name: "In review" });
    const doneLane = screen.getByRole("region", { name: "Done" });

    mockRect(inProgressLane, { left: 0, top: 44, width: 300, height: 500 });
    mockRect(inReviewLane, { left: 312, top: 44, width: 300, height: 500 });
    mockRect(doneLane, { left: 624, top: 44, width: 300, height: 500 });

    const findCard = (key: string): HTMLElement => {
      const found = Array.from(container.querySelectorAll<HTMLElement>("[data-workspace-board-card-id]"))
        .find((el) => el.dataset.workspaceBoardCardId === key);
      if (!found) throw new Error(`Card not found: ${key}`);
      return found;
    };

    const cardA = findCard(keyA);
    mockRect(cardA, { left: 10, top: 100, width: 280, height: 60 });

    // 1. Pointer drag card A from In progress -> In review
    dispatchPointer(cardA, "pointerdown", { button: 0, pointerId: 1, clientX: 50, clientY: 120 });
    dispatchPointer(document, "pointermove", { pointerId: 1, clientX: 400, clientY: 150 });
    dispatchPointer(document, "pointerup", { pointerId: 1, clientX: 400, clientY: 150 });

    expect(projects.worktreeStatuses?.[keyA]).toBe("in-review");
    rerender(renderBoard());
    expect(within(screen.getByRole("region", { name: "In review" })).getByText("aaa")).toBeInTheDocument();

    // 2. Native HTML5 drop from sidebar onto Done lane moves worktree B to completed
    startSidebarWorktreeDrag({ keys: [keyB], repoKey: REPO });
    fireEvent.dragOver(doneLane, { dataTransfer: { types: ["application/x-moshi-worktree-keys"], dropEffect: "move" } });
    fireEvent.drop(doneLane, { dataTransfer: { getData: () => JSON.stringify([keyB]) } });

    expect(projects.worktreeStatuses?.[keyB]).toBe("completed");
  });

  it("supports multi-selecting multiple cards and batch-dragging them to another status lane", () => {
    let projects = populatedBoardProjects;

    const { container } = render(
      <WorkspaceBoard
        open
        language="zh-CN"
        hosts={[host]}
        localUser="me"
        projects={projects}
        chats={[]}
        overviews={{ local: overview }}
        paneParents={{}}
        where={{}}
        connectedSessionIds={new Set()}
        unreadCompletedSessionIds={new Set()}
        onProjectsChange={(next) => { projects = next; }}
        onOpenSession={vi.fn()}
        onOpenChat={vi.fn()}
        onNewSession={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const findCard = (key: string): HTMLElement => {
      const found = Array.from(container.querySelectorAll<HTMLElement>("[data-workspace-board-card-id]"))
        .find((el) => el.dataset.workspaceBoardCardId === key);
      if (!found) throw new Error(`Card not found: ${key}`);
      return found;
    };

    const todoLane = screen.getByRole("region", { name: "Todo" });
    const inProgressLane = screen.getByRole("region", { name: "In progress" });
    mockRect(todoLane, { left: 0, top: 44, width: 300, height: 500 });
    mockRect(inProgressLane, { left: 312, top: 44, width: 300, height: 500 });

    const cardA = findCard(keyA);
    const cardB = findCard(keyB);
    mockRect(cardA, { left: 320, top: 100, width: 280, height: 60 });
    mockRect(cardB, { left: 320, top: 170, width: 280, height: 60 });

    const toggleMod = navigator.userAgent.includes("Mac") ? { metaKey: true } : { ctrlKey: true };
    fireEvent.click(cardA, toggleMod);
    fireEvent.click(cardB, toggleMod);
    expect(screen.getByText("已选 2 项")).toBeInTheDocument();

    dispatchPointer(cardA, "pointerdown", { button: 0, pointerId: 10, clientX: 360, clientY: 120 });
    dispatchPointer(document, "pointermove", { pointerId: 10, clientX: 120, clientY: 150 });
    dispatchPointer(document, "pointerup", { pointerId: 10, clientX: 120, clientY: 150 });

    expect(projects.worktreeStatuses?.[keyA]).toBe("todo");
    expect(projects.worktreeStatuses?.[keyB]).toBe("todo");
  });

  it("cancels drag on pointercancel, re-seeds manual ranks from displayed sort order, and awaits onSleepWorktrees", async () => {
    let projects: SidebarProjectsState = {
      ...populatedBoardProjects,
      workspaceBoardSortBy: "name",
      // Deliberately inverted stale manual ranks vs alphabetical name order (aaa, main, salmon)
      worktreeManualOrders: {
        [worktreeKey("local", WT_A)]: 100,
        [worktreeKey("local", REPO)]: 200,
        [worktreeKey("local", WT_B)]: 300,
      },
    };
    const onSleepWorktrees = vi.fn().mockRejectedValueOnce(new Error("sleep failed"));

    const renderBoard = (open = true) => (
      <WorkspaceBoard
        open={open}
        language="zh-CN"
        hosts={[host]}
        localUser="me"
        projects={projects}
        chats={[]}
        overviews={{ local: overview }}
        paneParents={{}}
        where={{}}
        connectedSessionIds={new Set()}
        unreadCompletedSessionIds={new Set()}
        onProjectsChange={(next) => { projects = next; }}
        onOpenSession={vi.fn()}
        onOpenChat={vi.fn()}
        onNewSession={vi.fn()}
        onSleepWorktrees={onSleepWorktrees}
        onClose={vi.fn()}
      />
    );

    const { rerender, container } = render(renderBoard(true));
    const inProgressLane = screen.getByRole("region", { name: "In progress" });
    const inReviewLane = screen.getByRole("region", { name: "In review" });
    mockRect(inProgressLane, { left: 0, top: 44, width: 300, height: 500 });
    mockRect(inReviewLane, { left: 312, top: 44, width: 300, height: 500 });

    const findCard = (key: string): HTMLElement => {
      const found = Array.from(container.querySelectorAll<HTMLElement>("[data-workspace-board-card-id]"))
        .find((el) => el.dataset.workspaceBoardCardId === key);
      if (!found) throw new Error(`Card not found: ${key}`);
      return found;
    };

    const cardA = findCard(keyA);
    const cardMain = findCard(keyMain);
    const cardB = findCard(keyB);
    mockRect(cardA, { left: 10, top: 60, width: 280, height: 60 });
    mockRect(cardMain, { left: 10, top: 130, width: 280, height: 60 });
    mockRect(cardB, { left: 10, top: 200, width: 280, height: 60 });

    // 1. pointercancel must NOT commit a status change
    dispatchPointer(cardA, "pointerdown", { button: 0, pointerId: 21, clientX: 50, clientY: 80 });
    dispatchPointer(document, "pointermove", { pointerId: 21, clientX: 400, clientY: 100 });
    dispatchPointer(document, "pointercancel", { pointerId: 21, clientX: 400, clientY: 100 });
    expect(projects.worktreeStatuses?.[keyA]).toBeUndefined();

    // 2. Same-lane reorder from name-sorted order [aaa, main, salmon] moving salmon above main -> [aaa, salmon, main]
    vi.spyOn(cardA, "getClientRects").mockReturnValue([cardA.getBoundingClientRect()] as unknown as DOMRectList);
    vi.spyOn(cardMain, "getClientRects").mockReturnValue([cardMain.getBoundingClientRect()] as unknown as DOMRectList);
    vi.spyOn(cardB, "getClientRects").mockReturnValue([cardB.getBoundingClientRect()] as unknown as DOMRectList);
    dispatchPointer(cardB, "pointerdown", { button: 0, pointerId: 22, clientX: 50, clientY: 220 });
    dispatchPointer(document, "pointermove", { pointerId: 22, clientX: 50, clientY: 135 });
    dispatchPointer(document, "pointerup", { pointerId: 22, clientX: 50, clientY: 135 });

    expect(projects.workspaceBoardSortBy).toBe("manual");
    const orders = projects.worktreeManualOrders ?? {};
    expect(orders[keyA]!).toBeGreaterThan(orders[keyB]!);
    expect(orders[keyB]!).toBeGreaterThan(orders[keyMain]!);

    // 3. Open context menu, verify failed onSleepWorktrees does not mark sleeping, and closing open=false dismisses menu
    fireEvent.contextMenu(cardA, { clientX: 100, clientY: 100 });
    const sleepButton = screen.getByRole("menuitem", { name: "休眠" });
    fireEvent.click(sleepButton);
    expect(await screen.findByRole("alert")).toHaveTextContent("sleep failed");
    expect(onSleepWorktrees).toHaveBeenCalledTimes(1);
    expect(projects.sleepingWorktrees ?? []).not.toContain(keyA);

    // Clicking empty board space via pointerdown dismisses the context menu even when area selection prevents mousedown
    fireEvent.contextMenu(cardA, { clientX: 100, clientY: 100 });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    const selectionSurface = container.querySelector<HTMLElement>("[data-workspace-board-selection-surface]")!;
    dispatchPointer(selectionSurface, "pointerdown", { button: 0, pointerId: 30, clientX: 500, clientY: 300 });
    expect(screen.queryByRole("menu")).toBeNull();

    // Clicking outside status settings commits a typed rename before dismissing
    fireEvent.click(screen.getByRole("button", { name: "工作区看板设置" }));
    const todoInput = screen.getByDisplayValue("Todo");
    todoInput.focus();
    fireEvent.change(todoInput, { target: { value: "Backlog" } });
    dispatchPointer(selectionSurface, "pointerdown", { button: 0, pointerId: 31, clientX: 500, clientY: 300 });
    expect(projects.workspaceStatuses?.find((s) => s.id === "todo")?.label).toBe("Backlog");

    // Closing board (open=false) also dismisses any open context menu
    fireEvent.contextMenu(cardA, { clientX: 100, clientY: 100 });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    rerender(renderBoard(false));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it.each(["隐藏", "取消固定"])("clears a linked worktree's directory pins via %s", (action) => {
    const alias = "/links/aaa";
    const retained = [{ hostId: "local", path: REPO }, { hostId: "remote", path: WT_A }];
    let projects: SidebarProjectsState = {
      directories: [
        { hostId: "local", path: `${WT_A}/` },
        { hostId: "local", path: `${WT_A}/src` },
        { hostId: "local", path: alias },
        ...retained,
      ],
      expanded: [],
      workspaceBoardFilters: { showAllWorkspaces: true },
    };
    const linkedOverview: WorktreeOverview = {
      ...overview,
      directories: { ...overview.directories, [alias]: { repo: REPO, worktree: WT_A } },
      repos: overview.repos.map((repo) => ({
        ...repo,
        worktrees: repo.worktrees.map((entry) => entry.path === WT_A ? { ...entry, moshi: false } : entry),
      })),
    };
    const renderBoard = () => (
      <WorkspaceBoard
        open
        language="zh-CN"
        hosts={[{ ...host, sessions: [] }]}
        localUser="me"
        projects={projects}
        chats={[]}
        overviews={{ local: linkedOverview }}
        paneParents={{}}
        where={{}}
        connectedSessionIds={new Set()}
        unreadCompletedSessionIds={new Set()}
        onProjectsChange={(next) => { projects = next; }}
        onOpenSession={vi.fn()}
        onOpenChat={vi.fn()}
        onNewSession={vi.fn()}
        onClose={vi.fn()}
      />
    );

    const { rerender } = render(renderBoard());
    fireEvent.contextMenu(screen.getByText("aaa"), { clientX: 100, clientY: 100 });
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: action }));

    expect(projects.directories).toEqual(retained);
    expect(projects.pinnedWorktrees ?? []).toEqual([]);
    rerender(renderBoard());
    expect(screen.queryByText("aaa")).not.toBeInTheDocument();
  });

  it("shows exact overflow count when a card has more than 4 sessions even with 0 chats", () => {
    const manySessionsHost: HostSnapshot = {
      ...host,
      sessions: [1, 2, 3, 4, 5].map((n) => makeSession(`s-${n}`, WT_A, { displayName: `Agent ${n}` })),
    };
    render(
      <WorkspaceBoard
        open
        language="zh-CN"
        hosts={[manySessionsHost]}
        localUser="me"
        projects={{ ...populatedBoardProjects, workspaceBoardKeys: [keyA] }}
        chats={[]}
        overviews={{ local: overview }}
        paneParents={{}}
        where={{}}
        connectedSessionIds={new Set()}
        unreadCompletedSessionIds={new Set()}
        onProjectsChange={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenChat={vi.fn()}
        onNewSession={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText("+1")).toBeInTheDocument();
  });
});

const indicatorSelector = "[data-workspace-board-card-drop-indicator]";
const previewSelector = "[data-workspace-board-card-drag-preview]";

function renderControlledBoard(
  initial: SidebarProjectsState = populatedBoardProjects,
  overrides: Partial<ComponentProps<typeof WorkspaceBoard>> = {},
) {
  const onOpenSession = vi.fn(), onOpenChat = vi.fn(), onNewSession = vi.fn(), onClose = vi.fn();
  const onProjectsChange = vi.fn();
  let projects = initial;
  function Board() {
    const [state, setState] = useState(initial);
    return <WorkspaceBoard open language="en" hosts={[host]} localUser="me" projects={state}
      chats={[]} overviews={{ local: overview }} paneParents={{}} where={{}}
      connectedSessionIds={new Set()} unreadCompletedSessionIds={new Set()}
      onProjectsChange={onProjectsChange} onUpdateProjects={update => {
        projects = update(projects);
        setState(projects);
      }}
      {...{ onOpenSession, onOpenChat, onNewSession, onClose }} {...overrides} />;
  }
  const view = render(<Board />);
  const card = (key: string) => {
    const element = Array.from(view.container.querySelectorAll<HTMLElement>("[data-workspace-board-card-id]"))
      .find(item => item.dataset.workspaceBoardCardId === key);
    if (!element) throw new Error(`Board card missing: ${key}`);
    return element;
  };
  return { ...view, card, projects: () => projects, onProjectsChange, onOpenSession, onOpenChat, onNewSession, onClose };
}

function boardMenu(card: HTMLElement) {
  fireEvent.contextMenu(card, { clientX: 90, clientY: 110 });
  return screen.getByRole("menu", { name: "Workspace actions" });
}

function chooseCardAction(card: HTMLElement, name: string) {
  fireEvent.click(within(boardMenu(card)).getByRole("menuitem", { name }));
}

function chooseSubmenuAction(card: HTMLElement, submenu: string, action: string, role = "menuitem") {
  fireEvent.click(within(boardMenu(card)).getByRole("menuitem", { name: submenu }));
  fireEvent.click(within(screen.getByRole("menu", { name: submenu })).getByRole(role, { name: action }));
}

function mockVisibleCard(card: HTMLElement, rect: Partial<DOMRect>) {
  mockRect(card, rect);
  vi.spyOn(card, "getClientRects").mockReturnValue([card.getBoundingClientRect()] as unknown as DOMRectList);
}

describe("WorkspaceBoard opt-in and card details", () => {
  it("passes the sidebar toggle to the start of the board header", () => {
    const onToggle = vi.fn();
    renderControlledBoard(undefined, {
      sidebarToggle: <button type="button" onClick={onToggle}>Show sidebar</button>,
    });

    const title = screen.getByRole("heading", { name: "Workspace board" });
    const toggle = within(title.closest(".wb-header")!).getByRole("button", { name: "Show sidebar" });
    expect(title.previousElementSibling).toContainElement(toggle);
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("removes the empty-board banner and exposes Add all + existing tasks inside the header + menu", () => {
    const c1 = sessionBoardKey("local", "claude-1");
    const c2 = sessionBoardKey("local", "claude-2");
    const initial: SidebarProjectsState = {
      directories: [], expanded: [], workspaceBoardKeys: [],
      worktreeStatuses: { [c2]: "in-review" },
      workspaceBoardFilters: { hideMainCheckout: true },
    };
    const view = renderControlledBoard(initial, { language: "zh-CN" });
    // Top green banner and standalone 新增状态列 button should NOT exist.
    expect(screen.queryByText(/个项目工作区可加入看板/)).toBeNull();
    expect(screen.queryByRole("button", { name: "新增状态列" })).toBeNull();
    expect(screen.queryByRole("button", { name: "全部加入看板" })).toBeNull();
    expect(view.projects()).toBe(initial);

    // Open the unified '+' dropdown menu on the right.
    fireEvent.click(screen.getByTestId("board-add-menu-btn"));
    const addDialog = screen.getByRole("dialog", { name: "添加" });
    expect(within(addDialog).getByRole("button", { name: "新增状态列" })).toBeVisible();
    fireEvent.click(within(addDialog).getByRole("button", { name: /全部加入看板/ }));
    expect(view.projects().workspaceBoardKeys).toEqual(expect.arrayContaining([c1, c2]));
    expect(screen.getByRole("region", { name: "In review" })).toContainElement(view.card(c2));
    expect(view.onNewSession).not.toHaveBeenCalled();
  });

  it("disables Add all in the + menu for a truly empty library without rendering an empty banner", () => {
    renderControlledBoard({ directories: [], expanded: [] }, { hosts: [], overviews: {} });
    expect(screen.queryByText(/Click \+ next to a column title/)).toBeNull();
    fireEvent.click(screen.getByTestId("board-add-menu-btn"));
    expect(screen.getByRole("button", { name: "Add all to board" })).toBeDisabled();
  });

  it("clears restrictive filters via the filter popover without changing membership or Show all scope", () => {
    const view = renderControlledBoard({
      ...populatedBoardProjects, workspaceBoardKeys: [keyB],
      workspaceBoardFilters: { hostIds: ["unavailable"], showAllWorkspaces: true },
    });
    expect(screen.queryByRole("button", { name: "Add all to board" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Filter workspaces" }));
    fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
    expect(view.projects().workspaceBoardFilters).toBeUndefined();
    expect(view.projects().workspaceBoardKeys).toEqual([keyB]);
    expect(view.card(keyB)).toBeVisible();
  });

  it("keeps Show all workspaces separate from adding tasks to the board", () => {
    const view = renderControlledBoard({ directories: [], expanded: [], workspaceBoardKeys: [] });
    expect(view.container.querySelector("[data-workspace-pin-drop-target]")).toBeNull();
    expect(screen.queryByRole("button", { name: "aaa" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Filter workspaces" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Show all workspaces" }));

    expect(view.projects().workspaceBoardFilters).toEqual({ showAllWorkspaces: true });
    expect(screen.getByRole("button", { name: "aaa" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Remove from board" })).not.toBeInTheDocument();

    chooseCardAction(view.card(keyA), "Add to Workspace Board");
    expect(view.projects().workspaceBoardKeys).toEqual([keyA]);
    chooseCardAction(view.card(keyA), "Remove from Board");
    expect(view.projects().workspaceBoardKeys ?? []).toEqual([]);
    expect(view.card(keyA)).toBeVisible();
  });

  it.each([
    ["In review", "in-review"],
    ["In progress", "in-progress"],
  ])("boards a sidebar worktree and assigns the %s lane", (laneName, statusId) => {
    const view = renderControlledBoard({ directories: [], expanded: [], workspaceBoardKeys: [] });
    const lane = screen.getByRole("region", { name: laneName });
    const dataTransfer = {
      types: ["application/x-moshi-worktree-keys"],
      getData: () => JSON.stringify([keyA]),
    };

    fireEvent.dragOver(lane, { dataTransfer });
    fireEvent.drop(lane, { dataTransfer });

    expect(view.projects().workspaceBoardKeys).toEqual([keyA]);
    expect(view.projects().worktreeStatuses).toEqual({ [keyA]: statusId });
    expect(within(lane).getByRole("button", { name: "aaa" })).toBeVisible();
  });

  it("removes only board membership through the card × button", () => {
    const onSleepWorktrees = vi.fn();
    const onDeleteSession = vi.fn();
    const onDeleteChat = vi.fn();
    const onRemoveProject = vi.fn();
    const worktreeInvoke = vi.fn();
    const initial = {
      ...populatedBoardProjects,
      worktreeStatuses: { [keyA]: "in-review" },
      pinnedWorktrees: [{ hostId: "local", path: WT_A }],
    };
    const view = renderControlledBoard(initial, {
      onSleepWorktrees, onDeleteSession, onDeleteChat, onRemoveProject, worktreeInvoke,
    });
    const remove = within(view.card(keyA)).getByRole("button", { name: "Remove from board" });
    expect(remove).toHaveAttribute("data-wb-no-drag", "true");

    fireEvent.click(remove);

    expect(view.projects()).toEqual({ ...initial, workspaceBoardKeys: [keyB, keyMain] });
    expect(screen.queryByRole("button", { name: "aaa" })).not.toBeInTheDocument();
    expect(view.onOpenSession).not.toHaveBeenCalled();
    expect(onSleepWorktrees).not.toHaveBeenCalled();
    expect(onDeleteSession).not.toHaveBeenCalled();
    expect(onDeleteChat).not.toHaveBeenCalled();
    expect(onRemoveProject).not.toHaveBeenCalled();
    expect(worktreeInvoke).not.toHaveBeenCalled();
  });

  it("removes a main checkout that was added through its project key", () => {
    const view = renderControlledBoard({ ...populatedBoardProjects, workspaceBoardKeys: [boardRepoKey] });
    const main = view.card(keyMain);

    fireEvent.click(within(main).getByRole("button", { name: "Remove from board" }));

    expect(view.projects().workspaceBoardKeys ?? []).toEqual([]);
    expect(main).not.toBeInTheDocument();
  });

  it("persists folder path depth, host badge, and inline summaries through vertical display switches", () => {
    const summary = "Move the workspace card controls";
    const view = renderControlledBoard({
      ...populatedBoardProjects,
      worktreeDetails: { [keyA]: { initialSummary: summary } },
    });
    const trigger = within(view.card(keyA)).getByRole("button", { name: "aaa" });
    expect(trigger.firstElementChild).toHaveClass("wb-card__header");
    expect(within(trigger).queryByText("This Mac")).not.toBeInTheDocument();
    expect(within(trigger).queryByText(summary)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Workspace board settings" }));
    const settings = within(screen.getByRole("dialog", { name: "Workspace board settings" }));
    const folderSwitch = settings.getByRole("switch", { name: "Folder path" });
    expect(folderSwitch).not.toBeChecked();
    expect(settings.queryByRole("radiogroup", { name: "Folder path" })).not.toBeInTheDocument();

    // Toggling Folder path switch enables 1 level immediately and reveals 1/2/3 level choices.
    fireEvent.click(folderSwitch);
    expect(folderSwitch).toBeChecked();
    expect(trigger.firstElementChild).toHaveClass("wb-card__folder-path");
    expect(trigger.firstElementChild).toHaveTextContent("orca");
    expect(view.projects().workspaceBoardDisplay).toEqual({ directoryPathDepth: 1 });

    for (const [depth, option, expectedPath] of [
      [2, "2 levels", "me/orca"],
      [3, "3 levels", "Users/me/orca"],
    ] as const) {
      fireEvent.click(settings.getByRole("radio", { name: option }));
      expect(trigger.firstElementChild).toHaveClass("wb-card__folder-path");
      expect(trigger.firstElementChild).toHaveTextContent(expectedPath);
      expect(view.projects().workspaceBoardDisplay).toEqual({ directoryPathDepth: depth });
    }

    const hostSwitch = settings.getByRole("switch", { name: "Show host" });
    fireEvent.click(hostSwitch);
    expect(within(trigger).getByText("This Mac")).toBeInTheDocument();
    expect(view.projects().workspaceBoardDisplay).toEqual({ directoryPathDepth: 3, showHost: true });

    const showSummary = settings.getByRole("switch", { name: "Show task summary on cards" });
    fireEvent.click(showSummary);
    expect(within(trigger).getByText(summary)).toHaveClass("wb-card__summary");
    expect(view.projects().workspaceBoardDisplay).toEqual({ directoryPathDepth: 3, showHost: true, showSummary: true });

    fireEvent.click(showSummary);
    expect(within(trigger).queryByText(summary)).not.toBeInTheDocument();
    fireEvent.click(folderSwitch);
    expect(trigger.firstElementChild).toHaveClass("wb-card__header");
    // Host badge still shows in meta row when folder path is off and Show host is on.
    expect(within(trigger).getByText("This Mac")).toBeInTheDocument();
    fireEvent.click(hostSwitch);
    expect(within(trigger).queryByText("This Mac")).not.toBeInTheDocument();
    expect(view.projects().workspaceBoardDisplay).toBeUndefined();
  });

  it("retains full remote host and repo names on hover alongside the filter count at minimum width", () => {
    vi.useFakeTimers();
    const hostName = "生产灰度环境超长主机名称测试-" + "us-west-2.ssh.example.org".repeat(4);
    const repo = "项目名称".repeat(24);
    const remote = {
      ...host, host: { ...host.host, id: "ssh", displayName: hostName, address: "ssh.example.org" },
      sessions: [makeSession("remote", `/srv/work/${repo}`, { hostId: "ssh" })],
    };
    const view = renderControlledBoard({
      directories: [], expanded: [], workspaceBoardColumnWidth: 220,
      workspaceBoardFilters: { showAllWorkspaces: true },
      workspaceBoardDisplay: { directoryPathDepth: 3, showHost: true },
    }, { hosts: [host, remote] });
    const trigger = within(view.card(worktreeKey("ssh", `/srv/work/${repo}`))).getByRole("button", { name: repo });
    expect(within(trigger).getByText(hostName)).toHaveClass("wb-card__host");
    fireEvent.mouseEnter(trigger);
    act(() => { vi.advanceTimersByTime(280); });
    expect(screen.getByRole("tooltip")).toHaveTextContent(hostName);
    expect(screen.getByRole("tooltip")).toHaveTextContent(`/srv/work/${repo}`);
    fireEvent.mouseLeave(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Filter workspaces" }));
    const filters = within(screen.getByRole("dialog", { name: "Filter workspaces" }));
    const row = filters.getByTitle(repo).closest("label")!;
    expect(within(row).getByTitle(hostName)).toHaveClass("wb-repo-filter__host");
    expect(within(row).getByText("1")).toHaveClass("wb-repo-filter__count");
    fireEvent.click(within(row).getByRole("checkbox"));
    expect(view.projects().workspaceBoardFilters?.repoKeys).toEqual([projectKey("ssh", `/srv/work/${repo}`)]);
  });

  it("omits repeated session and chat titles inline but keeps distinct notes, hover summaries and search", () => {
    vi.useFakeTimers();
    const chat: StructuredChatSummary = {
      id: "chat", hostId: "local", cwd: WT_B, agent: "claude", title: "Review chat",
      status: "idle", createdAt: "2026-11-26T10:00:00Z",
    };
    const view = renderControlledBoard({
      ...populatedBoardProjects,
      workspaceBoardDisplay: { showSummary: true },
      worktreeDetails: { [keyA]: { initialSummary: "  Claude  ", notes: "Keep this note" } },
    }, { chats: [chat] });
    for (const [key, title] of [[keyA, "Claude"], [keyB, chat.title]] as const) {
      const card = view.card(key);
      expect(card.querySelector(".wb-card__summary")).toBeNull();
      expect(within(card).getByTitle(title)).toHaveTextContent(title);
    }
    expect(within(view.card(keyA)).getByText("Keep this note")).toHaveClass("wb-card__notes");
    fireEvent.mouseEnter(within(view.card(keyA)).getByRole("button", { name: "aaa" }));
    act(() => { vi.advanceTimersByTime(280); });
    expect(screen.getByRole("tooltip")).toHaveTextContent("Claude");
    fireEvent.change(screen.getByTestId("board-search-input"), { target: { value: chat.title } });
    expect(view.card(keyB)).toBeVisible();
  });

  it("suppresses fallback session names but retains summaries matching only a collapsed row", () => {
    const sessions = [1, 2, 3, 4, 5].map((n) => makeSession(`s-${n}`, WT_B, { displayName: `Task ${n}` }));
    const view = renderControlledBoard({
      ...populatedBoardProjects,
      workspaceBoardDisplay: { showSummary: true },
      worktreeDetails: { [keyB]: { initialSummary: "Task 5" } },
    }, { hosts: [{ ...host, sessions: [host.sessions[0]!, ...sessions] }] });
    expect(view.card(keyA).querySelector(".wb-card__summary")).toBeNull();
    expect(within(view.card(keyA)).getByTitle("Claude")).toBeVisible();
    expect(within(view.card(keyB)).getByText("Task 5")).toHaveClass("wb-card__summary");
  });

  it("shows the delayed hover summary in a portal and cancels it on leave, pointer down, and click", () => {
    vi.useFakeTimers();
    const summary = "Move the workspace card controls";
    const notes = "Check folder display at each depth";
    const view = renderControlledBoard({
      ...populatedBoardProjects,
      worktreeDetails: { [keyA]: { initialSummary: summary, notes } },
    });
    const trigger = within(view.card(keyA)).getByRole("button", { name: "aaa" });
    const waitForHover = () => act(() => { vi.advanceTimersByTime(280); });

    fireEvent.mouseEnter(trigger);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.mouseLeave(trigger);
    waitForHover();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    fireEvent.mouseEnter(trigger);
    dispatchPointer(trigger, "pointerdown", { pointerId: 1, clientX: 10, clientY: 10 });
    waitForHover();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    dispatchPointer(document, "pointercancel", { pointerId: 1, clientX: 10, clientY: 10 });

    fireEvent.mouseEnter(trigger);
    waitForHover();
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.parentElement).toBe(document.body);
    expect(tooltip).toHaveTextContent("aaa");
    expect(tooltip).toHaveTextContent(REPO);
    expect(tooltip).toHaveTextContent("1 session");
    expect(tooltip).toHaveTextContent(summary);
    expect(tooltip).toHaveTextContent(notes);
    expect(within(trigger).queryByText(summary)).not.toBeInTheDocument();

    fireEvent.mouseLeave(trigger);
    expect(tooltip).not.toBeInTheDocument();
    fireEvent.mouseEnter(trigger);
    waitForHover();
    fireEvent.click(trigger);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("deletes a session through its subrow context menu", () => {
    const onDeleteSession = vi.fn();
    const view = renderControlledBoard(populatedBoardProjects, { onDeleteSession });
    const session = within(view.card(keyA)).getByRole("button", { name: /Claude/ });

    fireEvent.contextMenu(session, { clientX: 100, clientY: 100 });

    expect(screen.queryByRole("menu", { name: "Workspace actions" })).not.toBeInTheDocument();
    const menu = screen.getByRole("menu", { name: "Session actions" });
    expect(within(menu).getByRole("menuitem", { name: "Open session" })).toHaveFocus();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Delete session" }));
    expect(onDeleteSession).toHaveBeenCalledExactlyOnceWith(host.sessions[0]);
    expect(view.onOpenSession).not.toHaveBeenCalled();
    expect(menu).not.toBeInTheDocument();
  });

  it("opens a chat through its subrow context menu when deletion is unavailable", () => {
    const chat: StructuredChatSummary = {
      id: "chat-a", hostId: "local", cwd: WT_A, agent: "claude", title: "Review chat",
      status: "idle", createdAt: "2026-11-26T10:00:00Z",
    };
    const view = renderControlledBoard(populatedBoardProjects, { chats: [chat] });
    fireEvent.contextMenu(within(view.card(keyA)).getByRole("button", { name: /Review chat/ }));
    const menu = within(screen.getByRole("menu", { name: "Chat actions" }));

    expect(menu.queryByRole("menuitem", { name: "Delete chat" })).not.toBeInTheDocument();
    fireEvent.click(menu.getByRole("menuitem", { name: "Open chat" }));
    expect(view.onOpenChat).toHaveBeenCalledExactlyOnceWith(chat);
  });
});

describe("WorkspaceBoard interaction paths", () => {
  it("fits default columns to the pane and starts resizing from the visible width", () => {
    let width = 1191;
    let measure: () => void;
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { measure = callback; }
      observe() {}
      disconnect = disconnect;
    });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.matches(".wb-lanes-scroller") ? width : 0;
    });
    const view = renderControlledBoard();
    const resize = screen.getAllByRole("separator")[0]!;
    width = 511;
    act(() => measure());
    expect(resize).toHaveAttribute("aria-valuenow", "220");
    width = 1191;
    act(() => measure());
    expect(resize).toHaveAttribute("aria-valuenow", "288");
    expect(view.projects().workspaceBoardColumnWidth).toBeUndefined();
    dispatchPointer(resize, "pointerdown", { pointerId: 1, clientX: 300, clientY: 20 });
    dispatchPointer(document, "pointerup", { pointerId: 1, clientX: 315, clientY: 20 });
    expect(view.projects().workspaceBoardColumnWidth).toBe(303);
    expect(disconnect).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("board-add-menu-btn"));
    fireEvent.click(screen.getByRole("button", { name: "Add column" }));
    expect(screen.getByRole("region", { name: "Status 5" })).toBeVisible();
    expect(resize).toHaveAttribute("aria-valuenow", "303");
  });

  it("passes each lane's stable ID and displayed title from either create button", () => {
    const custom = { ...DEFAULT_WORKSPACE_STATUSES[0]!, id: "qa", label: "待验收" };
    const workspaceStatuses = [...DEFAULT_WORKSPACE_STATUSES, custom];
    const view = renderControlledBoard({ ...populatedBoardProjects, workspaceStatuses });
    for (const status of workspaceStatuses) {
      const lane = screen.getByRole("region", { name: status.label });
      const add = within(lane).getByTestId(`board-lane-add-${status.id}`);
      const footer = lane.querySelector(".wb-lane__footer-add")!;
      for (const button of [add, footer]) {
        fireEvent.click(button);
        expect(view.onNewSession).toHaveBeenLastCalledWith({
          hostId: "local", directory: REPO, forceWorktree: true,
          initialWorktreeStatus: status.id, initialWorktreeStatusLabel: status.label,
        });
      }
    }
    expect(view.onClose).not.toHaveBeenCalled();
  });

  it("starts from the project while its computer is still being read, but not from a known plain folder", () => {
    const status = DEFAULT_WORKSPACE_STATUSES[0]!;
    const target = { forceWorktree: true, initialWorktreeStatus: status.id, initialWorktreeStatusLabel: status.label };
    const press = (overviews: ComponentProps<typeof WorkspaceBoard>["overviews"]) => {
      const view = renderControlledBoard({ ...populatedBoardProjects, directories: [{ hostId: "local", path: REPO }] }, { overviews });
      fireEvent.click(screen.getByTestId(`board-lane-add-${status.id}`));
      const [context] = view.onNewSession.mock.lastCall!;
      view.unmount();
      return context;
    };
    // The repositories arrive a moment after the board opens: it must not matter who is faster.
    expect(press({})).toEqual({ hostId: "local", directory: REPO, ...target });
    expect(press({ local: overview })).toEqual({ hostId: "local", directory: REPO, ...target });
    expect(press({ local: { hostId: "local", directories: {}, repos: [], checkedAt: 1, error: "offline" } }))
      .toEqual({ hostId: "local", directory: REPO, ...target });
    expect(press({ local: { hostId: "local", directories: {}, repos: [], checkedAt: 1 } })).toEqual(target);
  });

  it("keeps the add-column action inside the + menu and respects the status limit", () => {
    const workspaceStatuses = Array.from({ length: MAX_WORKSPACE_STATUSES - 1 }, (_, i) => ({
      ...DEFAULT_WORKSPACE_STATUSES[0]!, id: `s-${i}`, label: `Lane ${i}`,
    }));
    const view = renderControlledBoard({ ...populatedBoardProjects, workspaceStatuses }, { language: "zh-CN" });
    const scroller = view.container.querySelector<HTMLElement>(".wb-lanes-scroller")!;
    Object.defineProperty(scroller, "scrollWidth", { value: 5556 });
    expect(screen.queryByRole("button", { name: "新增状态列" })).toBeNull();
    fireEvent.click(screen.getByTestId("board-add-menu-btn"));
    fireEvent.click(screen.getByRole("button", { name: "新增状态列" }));
    expect(view.projects().workspaceStatuses).toHaveLength(MAX_WORKSPACE_STATUSES);
    expect(scroller.scrollLeft).toBe(scroller.scrollWidth);
    fireEvent.click(screen.getByTestId("board-add-menu-btn"));
    expect(screen.getByRole("button", { name: "新增状态列" })).toBeDisabled();
  });

  it("persists filtering, sort, status appearance, column order, and keyboard and pointer resizing", () => {
    const view = renderControlledBoard({ ...populatedBoardProjects, workspaceBoardColumnWidth: 300 });
    const filters = screen.getByRole("button", { name: "Filter workspaces" });
    fireEvent.click(filters);
    fireEvent.click(screen.getByRole("checkbox", { name: "Hide default branch" }));
    expect(view.projects().workspaceBoardFilters).toEqual({ hideMainCheckout: true });
    expect(screen.queryByText("main")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Manual order" }));
    expect(view.projects().workspaceBoardSortBy).toBe("manual");
    fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
    expect(screen.getByText("main")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Workspace board settings" }));
    fireEvent.click(screen.getByRole("button", { name: "Add status" }));
    expect(screen.getByRole("region", { name: "Status 5" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Customize appearance: Todo" }));
    fireEvent.click(screen.getByRole("button", { name: "Violet" }));
    fireEvent.click(screen.getByRole("button", { name: "Flag" }));
    fireEvent.click(screen.getByRole("button", { name: "Move right: Todo" }));
    expect(view.projects().workspaceStatuses?.[1]).toMatchObject({ id: "todo", color: "violet", icon: "flag" });
    expect(screen.getAllByRole("region").slice(0, 2).map(lane => lane.getAttribute("aria-label"))).toEqual(["In progress", "Todo"]);

    const lane = screen.getByRole("region", { name: "In progress" });
    const resize = within(lane).getByRole("separator");
    fireEvent.keyDown(resize, { key: "ArrowRight" });
    const keyboardWidth = view.projects().workspaceBoardColumnWidth!;
    expect(keyboardWidth).toBeGreaterThan(300);
    dispatchPointer(resize, "pointerdown", { pointerId: 1, clientX: 300, clientY: 20 });
    dispatchPointer(document, "pointermove", { pointerId: 1, clientX: 330, clientY: 20 });
    dispatchPointer(document, "pointerup", { pointerId: 1, clientX: 330, clientY: 20 });
    expect(view.projects().workspaceBoardColumnWidth).toBe(keyboardWidth + 30);
    expect(resize).toHaveAttribute("aria-valuenow", String(keyboardWidth + 30));
    fireEvent.click(within(lane).getAllByRole("button", { name: "New workspace in In progress" }).at(-1)!);
    expect(view.onNewSession).toHaveBeenCalledWith(expect.objectContaining({ initialWorktreeStatus: "in-progress" }));
    expect(view.onProjectsChange).not.toHaveBeenCalled();
  });

  it("activates waiting sessions, chat-only worktrees and empty worktrees from their cards", () => {
    const chat: StructuredChatSummary = {
      id: "chat-b", hostId: "local", cwd: WT_B, agent: "claude", title: "Review chat",
      status: "idle", createdAt: "2026-11-26T10:00:00Z",
    };
    const waiting = makeSession("wait-a", WT_A, { runtimeState: "waiting" });
    const liveHost = { ...host, sessions: [host.sessions[0], makeSession("work-a", WT_A, { runtimeState: "working" }), waiting] };
    const view = renderControlledBoard(
      { ...populatedBoardProjects, sleepingWorktrees: [keyA] },
      { hosts: [liveHost], chats: [chat], activeChatId: chat.id, selectedSessionId: waiting.id },
    );
    expect(view.card(keyB)).toHaveClass("wb-card--active");
    fireEvent.click(view.card(keyB));
    expect(view.onOpenChat).toHaveBeenCalledExactlyOnceWith(chat);
    expect(view.card(keyA)).toHaveClass("wb-card--sleeping");
    fireEvent.click(view.card(keyA));
    expect(view.onOpenSession).toHaveBeenCalledExactlyOnceWith(waiting);
    expect(view.card(keyA)).not.toHaveClass("wb-card--sleeping");
    fireEvent.click(view.card(keyMain));
    expect(view.onNewSession).toHaveBeenCalledExactlyOnceWith({ hostId: "local", directory: REPO, fromWorktree: true });
  });

  it("marquee-selects cards and batch moves, pins, sleeps, and wakes them", async () => {
    vi.useFakeTimers();
    const view = renderControlledBoard();
    const surface = view.container.querySelector<HTMLElement>("[data-workspace-board-selection-surface]")!;
    mockRect(surface, { left: 0, top: 0, width: 900, height: 600 });
    mockRect(view.card(keyA), { left: 30, top: 100, width: 230, height: 50 });
    mockRect(view.card(keyB), { left: 30, top: 170, width: 230, height: 50 });
    mockRect(view.card(keyMain), { left: 30, top: 280, width: 230, height: 50 });
    dispatchPointer(surface, "pointerdown", { pointerId: 12, clientX: 20, clientY: 90 });
    dispatchPointer(document, "pointermove", { pointerId: 12, clientX: 270, clientY: 240 });
    act(() => { vi.advanceTimersToNextFrame(); });
    expect(view.card(keyA)).toHaveAttribute("data-workspace-board-card-area-selected", "true");
    dispatchPointer(document, "pointerup", { pointerId: 12, clientX: 270, clientY: 240 });
    expect(screen.getByText("2 selected")).toBeVisible();

    const batch = (name: string) => {
      fireEvent.contextMenu(view.card(keyA), { clientX: 90, clientY: 110 });
      const menu = screen.getByRole("menu", { name: "Board batch actions" });
      const item = within(menu).getByRole("menuitem", { name });
      fireEvent.click(item);
    };
    batch("Done");
    expect(view.projects().worktreeStatuses).toMatchObject({ [keyA]: "completed", [keyB]: "completed" });
    batch("Pin 2 workspaces");
    expect(view.projects().pinnedWorktrees).toEqual([{ hostId: "local", path: WT_A }, { hostId: "local", path: WT_B }]);
    batch("Unpin 2 workspaces");
    expect(view.projects().pinnedWorktrees ?? []).toEqual([]);
    batch("Sleep 2 workspaces");
    expect(view.projects().sleepingWorktrees).toEqual(expect.arrayContaining([keyA, keyB]));
    batch("Wake 2 workspaces");
    expect(view.projects().sleepingWorktrees ?? []).toEqual([]);

    fireEvent.contextMenu(view.card(keyA), { clientX: 90, clientY: 110 });
    expect(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Todo" })).toHaveFocus();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    batch("Archive 2 items from board");
    expect(view.projects().workspaceBoardKeys).toEqual([keyMain]);
    expect(view.projects().worktreeStatuses).toEqual({ [keyA]: "completed", [keyB]: "completed" });
  });

  it("reports rejected and unsuccessful open-in results, retries the original checkout, and handles copy errors", async () => {
    const open = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: "App missing" })
      .mockRejectedValueOnce(new Error("Error invoking remote method 'worktrees:open-in': Error: Launch denied"))
      .mockResolvedValueOnce({ ok: true });
    const invoke = vi.fn(async (channel: string, input?: unknown) => {
      if (channel === worktreeChannels.openIn) return open(input);
      if (channel === ipcChannels.clipboardWriteText) throw new Error("Clipboard denied");
      return [];
    });
    const view = renderControlledBoard(populatedBoardProjects, { worktreeInvoke: invoke as never });
    chooseSubmenuAction(view.card(keyA), "Open In", "Terminal");
    expect(await screen.findByRole("alert")).toHaveTextContent("App missing");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    const issue = await screen.findByRole("alert");
    expect(issue).toHaveTextContent("Launch denied");
    expect(issue).not.toHaveTextContent("Error invoking remote method");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry" })); });
    expect(screen.queryByRole("alert")).toBeNull();
    const target = { hostId: "local", path: WT_A, target: "terminal" };
    expect(open.mock.calls).toEqual([[target], [target], [target]]);
    chooseSubmenuAction(view.card(keyB), "Copy", "Copy Path");
    expect(await screen.findByRole("alert")).toHaveTextContent("Clipboard denied");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss message" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("rejects invalid and mixed stale drops without changing membership or accidentally accepting native files", () => {
    const initial = { directories: [], expanded: [], workspaceBoardKeys: [] };
    const view = renderControlledBoard(initial);
    const lane = screen.getByRole("region", { name: "Done" });
    startSidebarWorktreeDrag({ keys: [keyB] });
    const files = { types: ["Files"], getData: () => "" };
    fireEvent.dragOver(lane, { dataTransfer: files });
    expect(lane).not.toHaveClass("wb-lane--drag-over");
    expect(screen.getByRole("status")).toHaveTextContent("Drag a project name");
    fireEvent.drop(lane, { dataTransfer: files });
    endSidebarWorktreeDrag();
    for (const payload of ["bad-json", "[]", JSON.stringify([keyA, worktreeKey("other", WT_B)])]) {
      fireEvent.drop(lane, { dataTransfer: { types: [WORKTREE_DRAG_MIME], getData: () => payload } });
      expect(screen.getByRole("alert")).toHaveTextContent("Workspace not found");
      expect(view.projects()).toEqual(initial);
    }
  });

  it("reports a failed removal without blindly replaying stale sessions", async () => {
    const onRemoveProject = vi.fn().mockRejectedValueOnce(new Error("Stop failed"));
    const view = renderControlledBoard(populatedBoardProjects, { onRemoveProject });
    chooseCardAction(view.card(keyMain), "Remove Project from ELO");
    expect(await screen.findByRole("alert")).toHaveTextContent("Stop failed");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(onRemoveProject).toHaveBeenCalledOnce();
  });

  it("manages unread state, mute, status, handoff, and opening or copying a worktree", async () => {
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === worktreeChannels.openInApps) return [{ id: "terminal", label: "Terminal", available: true }];
      if (channel === worktreeChannels.openIn) return { ok: true };
      return undefined;
    });
    const onAcknowledgeSession = vi.fn(), onHandToBot = vi.fn();
    const view = renderControlledBoard(
      { ...populatedBoardProjects, unreadWorktrees: [keyA], sleepingWorktrees: [keyA] },
      { worktreeInvoke: invoke, onAcknowledgeSession, onHandToBot, unreadCompletedSessionIds: new Set(["claude-1"]) },
    );
    chooseCardAction(view.card(keyA), "Mark as Read");
    expect(onAcknowledgeSession).toHaveBeenCalledExactlyOnceWith("claude-1");
    expect(view.projects().unreadWorktrees ?? []).toEqual([]);
    chooseCardAction(view.card(keyB), "Mark as Unread");
    chooseCardAction(view.card(keyA), "Mute Notifications");
    expect(view.projects().unreadWorktrees).toContain(keyB);
    expect(view.projects().mutedWorktrees).toContain(keyA);
    chooseCardAction(view.card(keyA), "Wake");
    expect(view.projects().sleepingWorktrees ?? []).toEqual([]);

    chooseSubmenuAction(view.card(keyA), "Move to Status", "In review", "menuitemradio");
    expect(within(screen.getByRole("region", { name: "In review" })).getByText("aaa")).toBeVisible();
    chooseCardAction(view.card(keyA), "Hand off to Bot…");
    expect(onHandToBot).toHaveBeenCalledWith({ label: "aaa", sessions: [host.sessions[0]] });

    const menu = boardMenu(view.card(keyA));
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Open In" }));
    fireEvent.click(await within(screen.getByRole("menu", { name: "Open In" })).findByRole("menuitem", { name: "Terminal" }));
    expect(invoke).toHaveBeenCalledWith(worktreeChannels.openIn, { hostId: "local", path: WT_A, target: "terminal" });
    chooseSubmenuAction(view.card(keyA), "Copy", "Copy Path");
    expect(invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: WT_A });
  });

  it("edits worktree details, links a parent, and creates, clears, and reuses a project group", async () => {
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === worktreeChannels.openInApps) return [];
      if (channel === worktreeChannels.settingsGet) return { sharedDirectories: [], setupScript: "" };
      throw new Error(`Unexpected IPC: ${channel}`);
    });
    const view = renderControlledBoard(
      { ...populatedBoardProjects, directories: [{ hostId: "local", path: REPO }] },
      { worktreeInvoke: invoke },
    );
    const a = () => view.card(keyA);
    chooseCardAction(a(), "Edit Details…");
    let edit = within(screen.getByRole("dialog", { name: "Edit Worktree Details" }));
    const title = edit.getByRole("textbox", { name: "Display Title (Alias)" });
    expect(title).toHaveFocus();
    fireEvent.change(title, { target: { value: "  Release fix  " } });
    fireEvent.change(edit.getByRole("textbox", { name: "Notes / Description" }), { target: { value: "  Verify status  " } });
    fireEvent.keyDown(title, { key: "Enter" });
    expect(view.projects().worktreeDetails?.[keyA]).toEqual({ title: "Release fix", notes: "Verify status" });
    expect(within(a()).getByText("Release fix")).toBeVisible();

    chooseCardAction(a(), "Edit Details…");
    edit = within(screen.getByRole("dialog", { name: "Edit Worktree Details" }));
    await act(async () => { fireEvent.click(edit.getByRole("button", { name: "Repository Worktree Settings…" })); });
    expect(invoke).toHaveBeenCalledWith(worktreeChannels.settingsGet, { hostId: "local", repo: REPO });
    fireEvent.click(within(screen.getByRole("dialog", { name: /Worktree settings for/ })).getByRole("button", { name: "Cancel" }));

    chooseSubmenuAction(a(), "Parent & Children", "New Child Worktree…");
    expect(view.onNewSession).toHaveBeenCalledWith({ hostId: "local", directory: REPO, parentWorktreeKey: keyA, forceWorktree: true });
    chooseSubmenuAction(a(), "Parent & Children", "Set as Child…");
    const parent = within(screen.getByRole("dialog", { name: "Choose Parent Worktree" }));
    fireEvent.click(parent.getByRole("radio", { name: /salmon/ }));
    fireEvent.click(parent.getByRole("button", { name: "Apply" }));
    expect(view.projects().worktreeParents?.[keyA]).toBe(keyB);
    chooseSubmenuAction(a(), "Parent & Children", "Open Parent Worktree");
    expect(view.onOpenSession).toHaveBeenCalledWith(host.sessions[1]);
    chooseSubmenuAction(a(), "Parent & Children", "Remove Parent Link");
    expect(view.projects().worktreeParents?.[keyA]).toBeUndefined();

    chooseSubmenuAction(a(), "Project Group", "New Project Group…");
    const group = within(screen.getByRole("dialog", { name: "New Project Group" }));
    fireEvent.change(group.getByRole("textbox", { name: "Group Name" }), { target: { value: "  Release  " } });
    fireEvent.click(group.getByRole("button", { name: "Create & Add" }));
    const groupId = view.projects().worktreeGroups?.[boardRepoKey];
    expect(view.projects().folders).toEqual(expect.arrayContaining([expect.objectContaining({ id: groupId, name: "Release" })]));
    chooseSubmenuAction(a(), "Project Group", "Remove from Project Group");
    expect(view.projects().worktreeGroups?.[boardRepoKey]).toBeUndefined();
    chooseSubmenuAction(a(), "Project Group", "Release", "menuitemradio");
    expect(view.projects().worktreeGroups?.[boardRepoKey]).toBe(groupId);
  });

  it("inspects a worktree before deletion and clears its persisted state after confirmation", async () => {
    const candidate: WorktreeCleanupCandidate = {
      id: "candidate", token: "scan", hostId: "local", hostName: "This Mac", repo: REPO, repoName: "orca",
      path: WT_A, realPath: WT_A, name: "aaa", branch: "aaa", missing: false,
      git: { checked: true, clean: true, changes: 0, changeSamples: [], ahead: 0, behind: 0, unpushed: 0, ignoredFiles: null, submodules: false, nested: [] },
      branchFate: "delete", running: { sessions: [], tmux: [], stoppedChats: 0 }, flags: [], fingerprint: "fingerprint",
    };
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === worktreeChannels.openInApps) return [];
      if (channel === worktreeCleanupChannels.inspect) return candidate;
      if (channel === worktreeCleanupChannels.remove) return { ok: true };
      throw new Error(`Unexpected IPC: ${channel}`);
    });
    const onRefreshWorktrees = vi.fn();
    const view = renderControlledBoard({
      ...populatedBoardProjects, worktreeStatuses: { [keyA]: "todo", [keyB]: "completed" },
    }, { worktreeInvoke: invoke, onRefreshWorktrees });
    chooseCardAction(view.card(keyA), "Delete Worktree");
    const dialog = within(screen.getByRole("dialog", { name: /Delete worktree/ }));
    expect(await dialog.findByText(/Nothing would be lost/)).toBeVisible();
    expect(invoke).toHaveBeenCalledWith(worktreeCleanupChannels.inspect, expect.objectContaining({ hostId: "local", repo: REPO, path: WT_A }));
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain(worktreeCleanupChannels.remove);
    fireEvent.click(dialog.getByRole("button", { name: "Delete worktree" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(invoke).toHaveBeenCalledWith(worktreeCleanupChannels.remove, expect.objectContaining({ id: "candidate", token: "scan", acknowledged: true }));
    expect(onRefreshWorktrees).toHaveBeenCalledExactlyOnceWith("local");
    expect(view.projects().worktreeStatuses).toEqual({ [keyB]: "completed" });
  });
});

function mockHitTesting(hit: (x: number, y: number) => Element | null) {
  const previous = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: hit });
  onTestFinished(() => {
    if (previous) Object.defineProperty(document, "elementFromPoint", previous);
    else Reflect.deleteProperty(document, "elementFromPoint");
  });
}

describe("WorkspaceBoard drag feedback", () => {
  it("binary searches both the insertion slot and indicator across sparse card indices", () => {
    let accesses = 0;
    const rects = Array.from({ length: 500 }, (_, i) => ({
      get top() { accesses++; return i * 20; },
      get bottom() { accesses++; return i * 20 + 16; },
      get index() { accesses++; return i * 2; },
    }));
    expect(resolveCardDropIndexFromRects(rects, 400 * 20 + 8)).toBe(802);
    expect(resolveCardDropIndicatorY(rects, 802, 0)).toBe(8018);
    expect(accesses).toBeLessThan(40);
    expect(resolveCardDropIndexFromRects(rects, 10000)).toBe(999);
  });

  it("indexes 500 cards once, adjusts scroll and resized heights, and invalidates reordered lanes", async () => {
    let resize!: ResizeObserverCallback;
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) { resize = callback; }
      observe = vi.fn();
      disconnect = disconnect;
    });
    const geometry = new BoardDropGeometry();
    onTestFinished(() => { geometry.clear(); vi.unstubAllGlobals(); });
    const board = document.createElement("div");
    const lane = document.createElement("section");
    lane.dataset.workspaceStatusDropTarget = "";
    lane.dataset.workspaceStatus = "in-progress";
    const scroll = document.createElement("div");
    scroll.dataset.workspaceBoardLaneScroll = "";
    lane.append(scroll);
    board.append(lane);
    mockRect(scroll, { top: 100, height: 500, left: 40, width: 200 });
    mockHitTesting(() => scroll);
    let reads = 0;
    for (let i = 0; i < 500; i++) {
      const card = document.createElement("div");
      card.dataset.workspaceBoardCardId = String(i);
      card.dataset.workspaceBoardCardIndex = String(i);
      card.getClientRects = () => ({ length: 1 } as DOMRectList);
      card.getBoundingClientRect = () => {
        reads++;
        return new DOMRect(40, 100 + i * 50 - scroll.scrollTop, 200, 46);
      };
      scroll.append(card);
    }
    const target = () => getCardDropTarget(board, 50, 170, geometry);
    expect(target().dropIndex).toBe(1);
    for (let i = 1; i < 100; i++) {
      scroll.scrollTop = 50 * i;
      expect(target().dropIndex).toBe(i + 1);
    }
    expect(reads).toBe(500);
    resize([{ target: scroll.firstElementChild!, borderBoxSize: [{ blockSize: 96 }] } as unknown as ResizeObserverEntry], {} as ResizeObserver);
    expect(target().dropIndex).toBe(99);
    expect(reads).toBe(500);
    // Final release bypasses stale geometry even before observer delivery.
    expect(getCardDropTarget(board, 50, 170).dropIndex).toBe(100);
    expect(reads).toBe(1000);
    scroll.firstElementChild!.remove();
    await Promise.resolve();
    expect(target().dropIndex).toBe(100);
    expect(reads).toBe(1499);
    geometry.clear();
    expect(disconnect).toHaveBeenCalledTimes(2);
  });

  it("shows the insertion point, scrolls at lane edges, and cleans up a cancelled drag and its click", () => {
    vi.useFakeTimers();
    const view = renderControlledBoard({ ...populatedBoardProjects, workspaceBoardSortBy: "manual" });
    const body = view.container.querySelector<HTMLElement>("[data-workspace-board-selection-surface]")!;
    const scroller = body.querySelector<HTMLElement>("[data-workspace-board-lanes-scroller]")!;
    const lane = screen.getByRole("region", { name: "In progress" });
    const otherLane = screen.getByRole("region", { name: "In review" });
    const laneScroll = lane.querySelector<HTMLElement>("[data-workspace-board-lane-scroll]")!;
    const otherScroll = otherLane.querySelector<HTMLElement>("[data-workspace-board-lane-scroll]")!;
    mockRect(scroller, { left: 40, top: 80, width: 650, height: 360 });
    mockRect(lane, { left: 40, top: 80, width: 280, height: 360 });
    mockRect(laneScroll, { left: 40, top: 80, width: 280, height: 360 });
    mockRect(otherLane, { left: 365, top: 80, width: 325, height: 360 });
    mockRect(otherScroll, { left: 365, top: 80, width: 325, height: 360 });
    mockVisibleCard(view.card(keyA), { left: 50, top: 130, width: 260, height: 40 });
    const laneCards = Array.from(lane.querySelectorAll<HTMLElement>("[data-workspace-board-card-id]"));
    laneCards.filter(card => card !== view.card(keyA)).forEach((card, index) => {
      mockVisibleCard(card, { left: 50, top: 210 + 80 * index, width: 260, height: 40 });
    });
    mockHitTesting((x, _y) => {
      if (x >= 365) return otherScroll;
      if (x <= 320) return laneScroll;
      return body;
    });

    const pointerId = 19;
    const a = view.card(keyA);
    const namedChild = within(a).getByText("aaa");
    namedChild.id = "drag-source-label";
    const indicator = () => document.querySelector<HTMLElement>(indicatorSelector);
    const move = (clientX: number, clientY: number) => {
      dispatchPointer(document, "pointermove", { pointerId, clientX, clientY });
      act(() => { vi.advanceTimersToNextFrame(); });
    };
    dispatchPointer(a, "pointerdown", { pointerId, clientX: 70, clientY: 145 });
    move(72, 147);
    expect(document.querySelector(previewSelector)).toBeNull();
    move(85, 120);
    const preview = document.querySelector<HTMLElement>(previewSelector)!;
    expect(preview).toHaveAttribute("inert");
    expect(preview.querySelector("#drag-source-label")).toBeNull();
    expect(a).toHaveAttribute("data-workspace-board-card-pointer-dragging", "true");
    expect(indicator()).toHaveStyle({ transform: "translate3d(48px, 126px, 0)" });

    laneCards.forEach((card) => vi.mocked(card.getBoundingClientRect).mockClear());
    move(90, 195);
    for (const card of laneCards) expect(card.getBoundingClientRect).not.toHaveBeenCalled();
    expect(indicator()).toHaveStyle({ transform: "translate3d(48px, 190px, 0)" });
    move(330, 420);
    expect(indicator()).toHaveAttribute("data-workspace-status", "in-progress");
    expect(indicator()).toHaveStyle({ transform: "translate3d(48px, 334px, 0)" });
    expect(laneScroll.scrollTop).toBeGreaterThan(0);

    move(685, 430);
    expect(scroller.scrollLeft).toBeGreaterThan(0);
    expect(otherScroll.scrollTop).toBeGreaterThan(0);
    expect(indicator()).toHaveAttribute("data-workspace-status", "in-review");
    expect(indicator()).toHaveStyle({ transform: "translate3d(373px, 94px, 0)" });
    const right = scroller.scrollLeft;
    const bottom = laneScroll.scrollTop;
    move(45, 85);
    expect(scroller.scrollLeft).toBeLessThan(right);
    expect(laneScroll.scrollTop).toBeLessThan(bottom);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelector(previewSelector)).toBeNull();
    expect(document.documentElement).not.toHaveAttribute("data-workspace-board-pointer-dragging");
    expect(a).not.toHaveAttribute("data-workspace-board-card-pointer-dragging");
    expect(view.projects().worktreeStatuses).toBeUndefined();
    expect(view.projects().pinnedWorktrees).toBeUndefined();

    fireEvent.click(a);
    expect(view.onOpenSession).not.toHaveBeenCalled();
    fireEvent.click(a);
    expect(view.onOpenSession).toHaveBeenCalledExactlyOnceWith(host.sessions[0]);
  });

  it("uses the last nearby drop target during a layout shift and rejects a release outside the board", () => {
    vi.useFakeTimers();
    const view = renderControlledBoard();
    const surface = view.container.querySelector<HTMLElement>("[data-workspace-board-selection-surface]")!;
    const done = screen.getByRole("region", { name: "Done" });
    mockRect(done, { left: 615, top: 60, width: 280, height: 300 });
    mockRect(view.card(keyA), { left: 310, top: 120, width: 280, height: 60 });
    mockRect(view.card(keyB), { left: 310, top: 200, width: 280, height: 60 });
    mockHitTesting((_x, y) => y > 370 ? document.body : y > 360 ? surface : done);

    const drag = (id: number, card: HTMLElement, startY: number, releaseY: number) => {
      dispatchPointer(card, "pointerdown", { pointerId: id, clientX: 340, clientY: startY });
      dispatchPointer(document, "pointermove", { pointerId: id, clientX: 720, clientY: 358 });
      act(() => { vi.advanceTimersToNextFrame(); });
      expect(done).toHaveClass("wb-lane--drag-over");
      dispatchPointer(document, "pointerup", { pointerId: id, clientX: 720, clientY: releaseY });
      expect(done).not.toHaveClass("wb-lane--drag-over");
      expect(document.querySelector(previewSelector)).toBeNull();
    };

    drag(31, view.card(keyA), 140, 363);
    expect(view.projects().worktreeStatuses?.[keyA]).toBe("completed");
    drag(32, view.card(keyB), 220, 375);
    expect(view.projects().worktreeStatuses?.[keyB]).toBeUndefined();
    fireEvent.click(view.card(keyB));
    expect(view.onOpenSession).toHaveBeenCalledExactlyOnceWith(host.sessions[1]);
  });

  it("renders native sidebar drop feedback on lanes even when custom transfer metadata is stripped", () => {
    const view = renderControlledBoard({ directories: [], expanded: [], workspaceBoardSortBy: "manual" });
    const done = screen.getByRole("region", { name: "Done" });
    const todo = screen.getByRole("region", { name: "Todo" });
    mockRect(done, { left: 620, top: 55, width: 280, height: 400 });
    mockRect(done.querySelector<HTMLElement>("[data-workspace-board-lane-scroll]")!, { left: 620, top: 70, width: 280, height: 385 });
    // The native transfer has lost its custom type and data, but the sidebar started this drag.
    const transfer = { types: ["text/plain"], getData: () => "", dropEffect: "none" };
    function dispatchDrag(target: HTMLElement, type: string, init: MouseEventInit = {}) {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
      Object.defineProperty(event, "dataTransfer", { value: transfer });
      fireEvent(target, event);
    }

    startSidebarWorktreeDrag({ keys: [keyA], repoKey: REPO });
    dispatchDrag(done, "dragover", { clientX: 680, clientY: 110 });
    expect(done).toHaveClass("wb-lane--drag-over");
    expect(document.querySelector(indicatorSelector)).toHaveAttribute("data-workspace-status", "completed");
    dispatchDrag(done, "dragleave", { relatedTarget: within(done).getByText("Done") });
    expect(done).toHaveClass("wb-lane--drag-over");
    dispatchDrag(done, "dragleave", { relatedTarget: todo });
    expect(done).not.toHaveClass("wb-lane--drag-over");
    expect(document.querySelector(indicatorSelector)).toBeNull();

    dispatchDrag(done, "dragover", { clientX: 680, clientY: 110 });
    dispatchDrag(done, "drop", { clientX: 680, clientY: 110 });
    expect(view.projects().workspaceBoardKeys).toEqual([keyA]);
    expect(view.projects().worktreeStatuses?.[keyA]).toBe("completed");
    expect(view.card(keyA)).toBeVisible();
    expect(transfer.dropEffect).toBe("move");
  });

  it("routes board surface and column gaps to the nearest visible lane", () => {
    const alias = "/links/main";
    const overviewWithAlias: WorktreeOverview = { ...overview, directories: { ...overview.directories, [alias]: { repo: REPO, worktree: REPO, top: true } } };
    const view = renderControlledBoard({ directories: [{ hostId: "local", path: alias }], expanded: [] }, { overviews: { local: overviewWithAlias } });
    const todo = screen.getByRole("region", { name: "Todo" });
    const inProgress = screen.getByRole("region", { name: "In progress" });
    const body = view.container.querySelector<HTMLElement>("[data-workspace-board-selection-surface]")!;
    const scroller = view.container.querySelector<HTMLElement>("[data-workspace-board-lanes-scroller]")!;
    const grid = scroller.querySelector<HTMLElement>("[data-workspace-board-lane-grid]")!;
    mockRect(scroller, { left: 340, top: 110, width: 470, height: 600 });
    mockRect(todo, { left: 340, top: 110, width: 220, height: 600 });
    mockRect(inProgress, { left: 572, top: 110, width: 220, height: 600 });

    function drag(target: HTMLElement, type: string, x: number, types: string[]) {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x });
      Object.defineProperty(event, "dataTransfer", { value: { types, getData: () => "" } });
      fireEvent(target, event);
      return event;
    }

    startSidebarWorktreeDrag({ keys: [projectKey("local", alias)] });
    expect(drag(body, "dragover", 610, ["Files"]).defaultPrevented).toBe(false);
    expect(inProgress).not.toHaveClass("wb-lane--drag-over");
    expect(drag(body, "dragover", 610, []).defaultPrevented).toBe(true);
    expect(inProgress).toHaveClass("wb-lane--drag-over");
    drag(body, "drop", 610, []);
    expect(inProgress).not.toHaveClass("wb-lane--drag-over");
    expect(inProgress).toContainElement(view.card(keyMain));
    expect(view.projects().workspaceBoardKeys).toEqual([keyMain]);

    startSidebarWorktreeDrag({ keys: [keyA] });
    drag(grid, "dragover", 563, []);
    expect(todo).toHaveClass("wb-lane--drag-over");
    drag(grid, "drop", 563, []);
    expect(todo).toContainElement(view.card(keyA));
  });

  it("keeps a previously boarded alias visible after discovering its main checkout", () => {
    const alias = "/links/main";
    const aliasKey = worktreeKey("local", alias);
    const answer: WorktreeOverview = {
      ...overview,
      directories: { [alias]: { repo: REPO, worktree: REPO, top: true } },
      repos: [{ path: REPO, worktrees: [makeEntry(REPO, { main: true, branch: "main" })] }],
    };
    const view = renderControlledBoard({
      directories: [{ hostId: "local", path: alias }],
      expanded: [],
      workspaceBoardKeys: [aliasKey],
      worktreeStatuses: { [aliasKey]: "todo" },
    }, { hosts: [{ ...host, sessions: [makeSession("aliased-session", alias)] }], overviews: { local: answer } });

    const card = view.card(keyMain);
    expect(screen.getByRole("region", { name: "Todo" })).toContainElement(card);
    fireEvent.click(within(card).getByRole("button", { name: "Remove from board" }));
    expect(card).not.toBeInTheDocument();
    expect(view.projects().workspaceBoardKeys ?? []).toEqual([]);
  });

  it("supports dragging a single session or chat from the sidebar onto a lane and opening it directly", () => {
    const chat: StructuredChatSummary = {
      id: "chat-solo",
      hostId: "local",
      agent: "claude",
      title: "Fix login redirect",
      cwd: WT_A,
      status: "waiting",
      createdAt: "2026-11-26T10:00:00.000Z",
      updatedAt: "2026-11-26T10:05:00.000Z",
    };
    const sKey = sessionBoardKey("local", "claude-1");
    const cKey = chatBoardKey("local", "chat-solo");
    const view = renderControlledBoard(
      { directories: [{ hostId: "local", path: REPO }], expanded: [], workspaceBoardKeys: [] },
      { chats: [chat] },
    );

    const todoLane = screen.getByRole("region", { name: "Todo" });
    const reviewLane = screen.getByRole("region", { name: "In review" });

    startSidebarWorktreeDrag({ keys: [sKey] });
    fireEvent.dragOver(todoLane, { dataTransfer: { types: [WORKTREE_DRAG_MIME], dropEffect: "move" } });
    fireEvent.drop(todoLane, { dataTransfer: { types: [WORKTREE_DRAG_MIME], getData: () => JSON.stringify([sKey]) } });
    expect(todoLane).toContainElement(view.card(sKey));
    expect(view.card(sKey)).toHaveAttribute("data-workspace-board-card-kind", "session");

    startSidebarWorktreeDrag({ keys: [cKey] });
    fireEvent.dragOver(reviewLane, { dataTransfer: { types: [WORKTREE_DRAG_MIME], dropEffect: "move" } });
    fireEvent.drop(reviewLane, { dataTransfer: { types: [WORKTREE_DRAG_MIME], getData: () => JSON.stringify([cKey]) } });
    expect(reviewLane).toContainElement(view.card(cKey));
    expect(view.card(cKey)).toHaveAttribute("data-workspace-board-card-kind", "chat");

    fireEvent.click(within(view.card(cKey)).getByRole("button", { name: "Fix login redirect" }));
    expect(view.onOpenChat).toHaveBeenCalledWith(chat);
  });

  it("reveals a red archive button on left-to-right swipe and archives only from the board without affecting sidebar state", () => {
    vi.useFakeTimers();
    const sA = sessionBoardKey("local", "claude-1");
    const sB = sessionBoardKey("local", "claude-2");
    const initial: SidebarProjectsState = {
      directories: [{ hostId: "local", path: REPO }],
      expanded: ["host:local"],
      workspaceBoardKeys: [sA, sB],
      worktreeStatuses: { [sA]: "todo", [sB]: "todo" },
    };
    const onDeleteSession = vi.fn();
    const view = renderControlledBoard(initial, { language: "zh-CN", onDeleteSession });

    const card = view.card(sA);
    // Swipe left-to-right (macOS natural scroll wheel: deltaX < 0 slides content right to reveal left Archive button).
    fireEvent.wheel(card, { deltaX: -60, deltaY: 0 });
    act(() => { vi.advanceTimersByTime(150); });
    expect(card).toHaveClass("wb-card--swipe-revealed");

    const archiveBtn = within(card).getByTestId(`board-card-archive-${sA}`);
    expect(archiveBtn).toHaveAccessibleName("归档");
    fireEvent.click(archiveBtn);

    expect(view.projects().workspaceBoardKeys).toEqual([sB]);
    // Sidebar directories and expanded state are completely untouched.
    expect(view.projects().directories).toEqual([{ hostId: "local", path: REPO }]);
    expect(view.projects().expanded).toEqual(["host:local"]);
    expect(onDeleteSession).not.toHaveBeenCalled();
  });

  it("supports right-click cleanup on single-task cards, status lanes, and blank board areas without affecting the sidebar", () => {
    const sA = sessionBoardKey("local", "claude-1");
    const sB = sessionBoardKey("local", "claude-2");
    const initial: SidebarProjectsState = {
      directories: [{ hostId: "local", path: REPO }],
      expanded: ["host:local"],
      workspaceBoardKeys: [sA, sB],
      worktreeStatuses: { [sA]: "todo", [sB]: "in-review" },
    };
    const view = renderControlledBoard(initial, { language: "zh-CN" });

    // Right-click a single-task card to clear its current lane.
    fireEvent.contextMenu(view.card(sA), { clientX: 100, clientY: 100 });
    const taskMenu = screen.getByRole("menu", { name: "看板任务操作" });
    expect(within(taskMenu).getByRole("menuitem", { name: "归档（移出看板）" })).toBeVisible();
    fireEvent.click(within(taskMenu).getByRole("menuitem", { name: "清理「Todo」列" }));
    expect(view.projects().workspaceBoardKeys).toEqual([sB]);

    // Right-click a lane to clear that lane.
    const reviewLane = screen.getByRole("region", { name: "In review" });
    fireEvent.contextMenu(reviewLane, { clientX: 300, clientY: 120 });
    const laneMenu = screen.getByRole("menu", { name: "状态列操作" });
    fireEvent.click(within(laneMenu).getByRole("menuitem", { name: "清理「In review」列" }));
    expect(view.projects().workspaceBoardKeys ?? []).toEqual([]);

    // Right-click blank board surface to add all, then clear entire board.
    const boardBody = view.container.querySelector<HTMLElement>(".wb-body")!;
    fireEvent.contextMenu(boardBody, { clientX: 10, clientY: 10 });
    const boardMenu1 = screen.getByRole("menu", { name: "看板操作" });
    fireEvent.click(within(boardMenu1).getByRole("menuitem", { name: "全部加入看板" }));
    expect(view.projects().workspaceBoardKeys?.length).toBeGreaterThan(0);

    fireEvent.contextMenu(boardBody, { clientX: 10, clientY: 10 });
    const boardMenu2 = screen.getByRole("menu", { name: "看板操作" });
    fireEvent.click(within(boardMenu2).getByRole("menuitem", { name: "清理整个看板" }));
    expect(view.projects().workspaceBoardKeys ?? []).toEqual([]);
    // Sidebar state untouched.
    expect(view.projects().directories).toEqual([{ hostId: "local", path: REPO }]);
    expect(view.projects().expanded).toEqual(["host:local"]);
  });
});

it("keeps a board card in its lane but disables opening and dragging it until reconnection", () => {
  const jobs = new WorktreeJobs(vi.fn(), vi.fn());
  const onNewSession = vi.fn();
  const { container } = render(<WorktreeJobsContext.Provider value={jobs}>
    <WorkspaceBoard open language="en" hosts={[host]} localUser="me" projects={populatedBoardProjects}
      chats={[]} overviews={{ local: overview }} paneParents={{}} where={{}}
      connectedSessionIds={new Set()} unreadCompletedSessionIds={new Set()}
      onProjectsChange={vi.fn()} onOpenSession={vi.fn()} onOpenChat={vi.fn()} onNewSession={onNewSession} onClose={vi.fn()} />
  </WorktreeJobsContext.Provider>);
  const card = screen.getByRole("button", { name: "aaa" }).closest<HTMLElement>("[data-workspace-board-card-id]")!;
  act(() => jobs.receive({ ...candidate("aaa", { path: WT_A, hostId: "local" }), operationId: "op", state: "unknown", startedAt: 1 }));
  expect(container).toContainElement(card);
  expect(within(card).getByRole("status")).toHaveTextContent("Waiting for host…");
  expect(within(card).getByRole("button", { name: /Waiting for host/ })).toBeDisabled();
  expect(card).toHaveAttribute("data-wb-no-drag", "true");
  fireEvent.click(card);
  fireEvent.contextMenu(card);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(onNewSession).not.toHaveBeenCalled();
});
