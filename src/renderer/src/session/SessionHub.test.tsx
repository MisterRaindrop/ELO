// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Profiler, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot, SessionRecord, SidebarProjectsState, TmuxSessionInfo } from "../../../shared/contracts";
import { SessionHub, runtimeLabel } from "./SessionHub";
import { SESSION_DRAG_TYPE, endSessionDrag, onSessionDragEnd, readSessionDrag } from "../terminal/session-drag";
import { endSidebarWorktreeDrag, getActiveSidebarWorktreeDrag, WORKTREE_DRAG_MIME } from "../workspace-board/sidebar-drag-bridge";
import { worktreeKey } from "./worktree-groups";

const manual: SessionRecord = {
  id: "manual-1",
  provider: "tmux",
  hostId: "host-1",
  remoteSessionId: "1",
  tmuxPane: "1",
  displayName: "1",
  cwd: "/srv/app",
  runtimeState: "ready",
};

const host: HostSnapshot = {
  host: {
    id: "host-1",
    displayName: "host-b",
    address: "192.0.2.20",
    sshPort: 22,
    username: "root",
    authKind: "ssh-agent",
    preferredTransport: "mosh",
    createdAt: "2026-09-08T00:00:00.000Z",
    updatedAt: "2026-09-08T00:00:00.000Z",
  },
  runtimeState: "online",
  sessions: [manual],
};

const stored = new Map<string, string>();
beforeEach(() => {
  stored.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  });
});
afterEach(() => {
  endSidebarWorktreeDrag();
  cleanup();
  vi.unstubAllGlobals();
});

const folder = (name: string): HTMLElement => {
  const section = [...document.querySelectorAll<HTMLElement>(".sidebar-folder")]
    .find((element) => element.querySelector(".sidebar-folder__name")?.textContent === name);
  if (!section) throw new Error(`no folder ${name}`);
  return section;
};
const folderToggle = (name: string): HTMLElement => folder(name).querySelector<HTMLElement>(".sidebar-folder__main")!;
const folderNames = (): string[] => [...document.querySelectorAll(".sidebar-folder__name")].map((element) => element.textContent ?? "");
const dataTransfer = () => ({ effectAllowed: "none", dropEffect: "none", setData: vi.fn(), setDragImage: vi.fn() });
const dragEvent = (type: "dragover" | "drop", transfer: ReturnType<typeof dataTransfer>, clientY = 5): MouseEvent => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY });
  Object.defineProperty(event, "dataTransfer", { value: transfer });
  return event;
};
const sessionRow = (name: string): HTMLElement => {
  const row = [...document.querySelectorAll<HTMLElement>(".sidebar-session")]
    .find((element) => element.querySelector(".sidebar-session__name")?.textContent === name);
  if (!row) throw new Error(`no session ${name}`);
  return row;
};
const rect = (height: number) => ({ x: 0, y: 0, top: 0, left: 0, right: 200, bottom: height, width: 200, height, toJSON: () => ({}) });

describe("SessionHub structured chats", () => {
  const chat = (id: string, status: "working" | "waiting" | "stopped" | "idle", extra: Record<string, unknown> = {}) => ({
    id, hostId: "host-1", cwd: "/srv/app", agent: "codex" as const, title: `chat ${id}`, createdAt: "2026-11-20T00:00:00Z", status, ...extra,
  });

  it("lists chats in their machine's folder with the sessions, with their state, and opens one on click", () => {
    const onSelect = vi.fn();
    renderHub({ chats: { list: [chat("a", "waiting"), chat("b", "stopped", { cwd: "/srv/other" })], onSelect, onEnd: vi.fn(), onDelete: vi.fn() } });
    // A chat waiting for an answer opens its folder; the folder counts sessions and chats.
    expect(folderToggle("host-b")).toHaveAttribute("aria-expanded", "true");
    expect(folder("host-b").querySelector(".sidebar-folder__count")).toHaveTextContent("3");
    const row = sessionRow("chat a");
    expect(row).toHaveTextContent("聊天");
    expect(row).toHaveTextContent("等你回答");
    // In its directory's folder, which needs no tag for it.
    expect(row.closest("[data-folder-key]")).toBe(folder("app"));
    expect(row.querySelector(".sidebar-session__tag:not(.sidebar-session__tag--kind)")).toBeNull();
    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }));
    // A stopped chat stays listed, in the folder of its own directory.
    expect(sessionRow("chat b")).toHaveTextContent("已停止");
    expect(sessionRow("chat b").closest("[data-folder-key]")).toBe(folder("other"));
  });

  it("offers 结束, 删除 and 在终端里继续 in a chat's menu", () => {
    const onEnd = vi.fn(), onDelete = vi.fn(), onContinueInTerminal = vi.fn();
    const running = chat("a", "idle", { agentSessionId: "019a0000-0000-7000-8000-000000000001" });
    const acpRunning = chat("c", "idle", { agent: "antigravity" });
    const acpStopped = chat("d", "stopped", { agent: "gemini", updatedAt: "2026-11-21T00:00:00Z" });
    renderHub({ chats: { list: [running, chat("b", "stopped"), acpRunning, acpStopped], activeId: "a", onSelect: vi.fn(), onEnd, onDelete, onContinueInTerminal } });
    fireEvent.click(folderToggle("host-b"));
    expect(sessionRow("chat a")).toHaveClass("sidebar-session--active");
    fireEvent.contextMenu(sessionRow("chat a"));
    const menu = screen.getByRole("menu", { name: "聊天操作" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "结束" }));
    expect(onEnd).toHaveBeenCalledWith(running);
    fireEvent.contextMenu(sessionRow("chat a"));
    fireEvent.click(within(screen.getByRole("menu", { name: "聊天操作" })).getByRole("menuitem", { name: "在终端里继续" }));
    expect(onContinueInTerminal).toHaveBeenCalledWith(running);
    // An active ACP/Antigravity chat without agentSessionId still offers 在终端里继续 via handoff.
    fireEvent.contextMenu(sessionRow("chat c"));
    fireEvent.click(within(screen.getByRole("menu", { name: "聊天操作" })).getByRole("menuitem", { name: "在终端里继续" }));
    expect(onContinueInTerminal).toHaveBeenCalledWith(acpRunning);
    fireEvent.contextMenu(sessionRow("chat d"));
    fireEvent.click(within(screen.getByRole("menu", { name: "聊天操作" })).getByRole("menuitem", { name: "在终端里继续" }));
    expect(onContinueInTerminal).toHaveBeenCalledWith(acpStopped);
    // A stopped chat that never started its conversation: nothing to end, nothing to continue.
    fireEvent.contextMenu(sessionRow("chat b"));
    const stopped = screen.getByRole("menu", { name: "聊天操作" });
    expect(within(stopped).queryByRole("menuitem", { name: "结束" })).toBeNull();
    expect(within(stopped).queryByRole("menuitem", { name: "在终端里继续" })).toBeNull();
    fireEvent.click(within(stopped).getByRole("menuitem", { name: "删除" }));
    expect(onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: "b" }));
  });
});

it("mounts the daily chat slot above Bot and keeps its needs outside project folders", () => {
  renderHub({
    bots: { count: 0, listRef: vi.fn(), actionsRef: vi.fn() },
    dailyChatSection: <section aria-label="日常聊天"><button type="button">新聊天</button></section>,
    dailyChatNeeds: [{ id: "daily-only", title: "日常会话", driver: "codex", updatedAt: "2026-12-01T00:00:00Z" }],
  });
  const daily = screen.getByRole("region", { name: "日常聊天" });
  expect(daily.parentElement).toHaveClass("session-hub__list");
  expect(daily.nextElementSibling).toHaveClass("sidebar-section--bots");
  expect(within(daily).getByRole("button", { name: "新聊天" })).toBeInTheDocument();
  expect(document.querySelector(".sidebar-folder")?.textContent).not.toContain("日常会话");
  expect(screen.getByRole("button", { name: "查看收件箱（1）" })).toBeInTheDocument();
});

describe("SessionHub sessions", () => {
  it("lists each machine folded, with how its sessions are kept and reached, and its sessions by directory", () => {
    const onSelectSession = vi.fn();
    const onAcknowledgeSession = vi.fn();
    renderHub({ onSelectSession, onAcknowledgeSession });
    expect(folderNames()).toEqual(["host-b"]);
    expect(folderToggle("host-b")).toHaveAttribute("aria-expanded", "false");
    expect(folder("host-b").querySelector(".sidebar-machine__meta")).toHaveTextContent("tmux · mosh");
    expect(folder("host-b").querySelector(".sidebar-machine__icon--online")).not.toBeNull();
    expect(folder("host-b").querySelector(".sidebar-folder__row")).toHaveAttribute("title", expect.stringContaining("root@192.0.2.20"));
    expect(folder("host-b").querySelector(".sidebar-folder__count")).toHaveTextContent("1");
    expect(document.querySelector(".sidebar-session")).toBeNull();

    fireEvent.click(folderToggle("host-b"));
    // Directories start open; a session in its directory's folder needs no tag.
    expect(folderNames()).toEqual(["host-b", "app"]);
    expect(folderToggle("app")).toHaveAttribute("aria-expanded", "true");
    expect(sessionRow("1").querySelector(".sidebar-session__tag")).toBeNull();
    fireEvent.click(sessionRow("1"));
    expect(onAcknowledgeSession).toHaveBeenCalledWith(manual.id);
    expect(onSelectSession).toHaveBeenCalledWith(manual);
  });

  it("keeps a session that has not said where it is under 目录未知, and moves it to its directory once tmux finds it", () => {
    const unplaced: SessionRecord = { ...manual, id: "unplaced", remoteSessionId: "11", tmuxPane: undefined, displayName: "11", cwd: undefined };
    const opened = { directories: [], expanded: ["host:host-1"] };
    const { rerender } = renderHub({ hosts: [{ ...host, sessions: [manual, unplaced] }], projects: opened });
    expect(folderNames()).toEqual(["host-b", "app", "目录未知"]);
    expect(sessionRow("11").closest("[data-folder-key]")).toBe(folder("目录未知"));
    rerender(hubElement({ hosts: [{ ...host, sessions: [manual, unplaced] }], projects: opened, foundDirectories: { unplaced: "/srv/app" } }));
    expect(folderNames()).toEqual(["host-b", "app"]);
    expect(sessionRow("11").closest("[data-folder-key]")).toBe(folder("app"));
  });

  it("puts this Mac first-person and the daemon in words, home last, and a kept directory groups what works below it", () => {
    const mac: HostSnapshot = {
      ...host,
      host: { ...host.host, id: "mac", displayName: "local", address: "127.0.0.1", username: "me", sessionKeeper: "daemon" },
      sessions: [
        { ...manual, id: "h", hostId: "mac", displayName: "home", remoteSessionId: "home", tmuxPane: "home", cwd: "/Users/me" },
        { ...manual, id: "d", hostId: "mac", displayName: "deep", remoteSessionId: "deep", tmuxPane: "deep", cwd: "/w/example-repo/src" },
        { ...manual, id: "m", hostId: "mac", displayName: "hub", remoteSessionId: "hub", tmuxPane: "hub", cwd: "/w/moshihub" },
      ],
    };
    renderHub({ hosts: [mac], localUser: "me", projects: { directories: [{ hostId: "mac", path: "/w/example-repo" }], expanded: ["host:mac"] } });
    expect(folder("local").querySelector(".sidebar-machine__meta")).toHaveTextContent("本机 · 后台进程");
    expect(folderNames()).toEqual(["local", "example-repo", "moshihub", "~"]);
    // Deeper than its folder's directory, a session names its own.
    expect(within(sessionRow("deep")).getByText("src")).toHaveClass("sidebar-session__tag");
  });

  it("folds a directory and remembers it, keeps or lets go of one from its menu, and starts a session there", () => {
    let saved: SidebarProjectsState | undefined;
    const onNewSession = vi.fn();
    const onCleanupWorktrees = vi.fn();
    renderHub({ projects: { directories: [], expanded: ["host:host-1"] }, onProjectsChange: (next: SidebarProjectsState) => { saved = next; }, onNewSession, onCleanupWorktrees });
    fireEvent.click(folderToggle("app"));
    expect(saved?.collapsed).toEqual(["host-1\u0000/srv/app"]);
    fireEvent.click(screen.getByRole("button", { name: "在这里新建会话: app" }));
    expect(onNewSession).toHaveBeenCalledWith({ hostId: "host-1", directory: "/srv/app" });
    fireEvent.contextMenu(folderToggle("app"), { clientX: 40, clientY: 50 });
    const menu = screen.getByRole("menu", { name: "目录操作" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "固定在列表里" }));
    expect(saved?.directories).toEqual([{ hostId: "host-1", path: "/srv/app" }]);
    fireEvent.contextMenu(folderToggle("app"), { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "清理 worktree…" }));
    expect(onCleanupWorktrees).toHaveBeenCalledWith({ hostId: "host-1", directory: "/srv/app" });
  });

  it("gives task-related focus priority over a different active terminal", () => {
    const related: SessionRecord = { ...manual, id: "manual-related", remoteSessionId: "moshi-1", tmuxPane: "moshi-1", displayName: "moshi-1" };
    const { rerender } = renderHub({ hosts: [{ ...host, sessions: [manual, related] }] });
    rerender(hubElement({ hosts: [{ ...host, sessions: [manual, related] }], selectedSessionId: manual.id, relatedSessionId: related.id }));
    expect(sessionRow("1")).not.toHaveClass("sidebar-session--active");
    expect(sessionRow("moshi-1")).toHaveClass("sidebar-session--task-related");
  });

  it("shows a tmux shortcut as connected while its Hub terminal is active", () => {
    renderHub({ connectedSessionIds: new Set([manual.id]) });
    fireEvent.click(folderToggle("host-b"));
    expect(screen.getByRole("button", { name: /1.*已连接/ })).toBeInTheDocument();
  });

  it("keeps a completed session green and exposes a dismissible unread result", () => {
    const completed = { ...manual, runtimeState: "completed" as const };
    const onAcknowledgeSession = vi.fn();
    const onSelectSession = vi.fn();
    renderHub({
      hosts: [{ ...host, sessions: [completed] }],
      connectedSessionIds: new Set([completed.id]),
      unreadCompletedSessionIds: new Set([completed.id]),
      onAcknowledgeSession,
      onSelectSession,
    });
    fireEvent.click(folderToggle("host-b"));
    expect(document.querySelector(".sidebar-session__state--unread")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /标记完成通知为已读.*1/ }));
    expect(onAcknowledgeSession).toHaveBeenCalledWith(completed.id);

    fireEvent.click(screen.getByRole("button", { name: /^1\s*已完成$/ }));
    expect(onAcknowledgeSession).toHaveBeenLastCalledWith(completed.id);
    expect(onSelectSession).toHaveBeenCalledWith(completed);
  });

  it("removes a connection, or opens its linked task without selecting the terminal, from its row's menu", () => {
    const onDeleteSession = vi.fn();
    const onOpenTask = vi.fn();
    const onSelectSession = vi.fn();
    const linkedTask = { id: "task-1", title: "后台刷新 Iceberg 元数据", stage: "develop" as const, priority: "medium" as const, checklist: [], sessionId: manual.id, createdAt: "2026-09-11T00:00:00.000Z", updatedAt: "2026-09-11T00:00:00.000Z" };
    renderHub({ onDeleteSession, onOpenTask, onSelectSession, tasks: [linkedTask] });
    fireEvent.click(folderToggle("host-b"));
    fireEvent.contextMenu(sessionRow("1"), { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "在任务看板中打开: 后台刷新 Iceberg 元数据" }));
    expect(onOpenTask).toHaveBeenCalledWith(linkedTask);
    expect(onSelectSession).not.toHaveBeenCalled();
    fireEvent.contextMenu(sessionRow("1"), { clientX: 40, clientY: 50 });
    const deleteItem = screen.getByRole("menuitem", { name: "删除会话" });
    expect(deleteItem).toHaveClass("sidebar-menu__danger");
    fireEvent.click(deleteItem);
    expect(onDeleteSession).toHaveBeenCalledWith(manual);
  });

  it("moves a session before another session in its machine's folder", () => {
    const zero = { ...manual, id: "manual-0", remoteSessionId: "0", tmuxPane: "0", displayName: "0" };
    const one = { ...manual, id: "manual-1", remoteSessionId: "1", tmuxPane: "1", displayName: "1" };
    const onMoveSession = vi.fn();
    renderHub({ hosts: [{ ...host, sessions: [zero, one] }], onMoveSession });
    fireEvent.click(folderToggle("host-b"));
    const firstShell = sessionRow("0").closest(".sidebar-session-shell") as HTMLDivElement;
    const secondShell = sessionRow("1").closest(".sidebar-session-shell") as HTMLDivElement;
    expect(secondShell).toHaveAttribute("title", "1 · 拖到别的文件夹，或拖动调整顺序；拖到终端分格的边上可分屏");
    vi.spyOn(firstShell, "getBoundingClientRect").mockReturnValue(rect(28));
    const transfer = dataTransfer();
    fireEvent.dragStart(secondShell, { dataTransfer: transfer });
    // The drag carries the session for the terminal panes too.
    expect(transfer.setData).toHaveBeenCalledWith(SESSION_DRAG_TYPE, one.id);
    const workspaceKey = worktreeKey(one.hostId, manual.cwd!);
    expect(transfer.setData).toHaveBeenCalledWith(WORKTREE_DRAG_MIME, JSON.stringify([workspaceKey]));
    fireEvent(firstShell, dragEvent("dragover", transfer));
    expect(firstShell).toHaveClass("sidebar-session-shell--drop-before");
    fireEvent(firstShell, dragEvent("drop", transfer));
    expect(onMoveSession).toHaveBeenCalledWith(one.id, zero.id);
    expect(getActiveSidebarWorktreeDrag()).toBeNull();
  });

  it("offers a split pane's workspace to the board and releases the drag after a terminal drop", () => {
    const zero = { ...manual, id: "manual-0", remoteSessionId: "0", tmuxPane: "0", displayName: "0" };
    const one = { ...manual, id: "manual-1", remoteSessionId: "1", tmuxPane: "1", displayName: "1" };
    const onMoveSession = vi.fn();
    renderHub({ hosts: [{ ...host, sessions: [zero, one] }], paneParents: { "manual-1": "manual-0" }, onMoveSession });
    fireEvent.click(folderToggle("host-b"));
    const tabShell = sessionRow("0").closest(".sidebar-session-shell") as HTMLDivElement;
    const paneShell = sessionRow("1").closest(".sidebar-session-shell") as HTMLDivElement;
    expect(paneShell).toHaveClass("sidebar-session-shell--pane");
    expect(paneShell).toHaveAttribute("draggable", "true");
    expect(paneShell).toHaveAttribute("title", "1 · 拖到终端分格的边上，移到那里分屏");
    vi.spyOn(tabShell, "getBoundingClientRect").mockReturnValue(rect(28));
    const transfer = { ...dataTransfer(), types: [SESSION_DRAG_TYPE], getData: () => "" };
    fireEvent.dragStart(paneShell, { dataTransfer: transfer });
    expect(transfer.setData).toHaveBeenCalledWith(SESSION_DRAG_TYPE, one.id);
    expect(transfer.setData).toHaveBeenCalledWith(WORKTREE_DRAG_MIME, JSON.stringify([worktreeKey(one.hostId, manual.cwd!)]));
    expect(transfer.setData).not.toHaveBeenCalledWith("text/plain", expect.anything());
    expect(readSessionDrag(transfer as unknown as DataTransfer)).toBe(one.id);
    expect(paneShell).toHaveClass("sidebar-session-shell--dragging");
    // No row or folder of the sidebar takes it: it stays under its tab.
    const over = dragEvent("dragover", transfer);
    fireEvent(tabShell, over);
    expect(over.defaultPrevented).toBe(false);
    const overFolder = dragEvent("dragover", transfer);
    fireEvent(folder("host-b").querySelector(".sidebar-folder__row")!, overFolder);
    expect(overFolder.defaultPrevented).toBe(false);
    fireEvent(tabShell, dragEvent("drop", transfer));
    expect(onMoveSession).not.toHaveBeenCalled();
    // A pane took the drop elsewhere: the row is let go though its dragend never comes.
    act(() => endSessionDrag());
    expect(paneShell).not.toHaveClass("sidebar-session-shell--dragging");
    expect(readSessionDrag(transfer as unknown as DataTransfer)).toBeUndefined();
    expect(getActiveSidebarWorktreeDrag()).toBeNull();
  });

  it("drags a chat's row and a folder without a session for the terminal panes", () => {
    renderHub({ chats: { list: [{ id: "c1", hostId: "host-1", cwd: "/srv/app", agent: "codex", title: "chat c1", createdAt: "2026-11-20T00:00:00Z", status: "idle" }], onSelect: vi.fn(), onEnd: vi.fn(), onDelete: vi.fn() } });
    fireEvent.click(folderToggle("host-b"));
    const chatTransfer = dataTransfer();
    fireEvent.dragStart(document.querySelector("[data-chat-id='c1']")!, { dataTransfer: chatTransfer });
    expect(chatTransfer.setData).not.toHaveBeenCalledWith(SESSION_DRAG_TYPE, expect.anything());
    const folderTransfer = dataTransfer();
    fireEvent.dragStart(folder("host-b").querySelector(".sidebar-folder__row")!, { dataTransfer: folderTransfer });
    expect(folderTransfer.setData).not.toHaveBeenCalledWith(SESSION_DRAG_TYPE, expect.anything());
  });

  it("re-renders a session drag preview only when the drop place changes", () => {
    const zero = { ...manual, id: "manual-0", remoteSessionId: "0", tmuxPane: "0", displayName: "0" };
    const one = { ...manual, id: "manual-1", remoteSessionId: "1", tmuxPane: "1", displayName: "1" };
    let commits = 0;
    render(<Profiler id="hub" onRender={() => { commits += 1; }}>{hubElement({ hosts: [{ ...host, sessions: [zero, one] }] })}</Profiler>);
    fireEvent.click(folderToggle("host-b"));
    const firstShell = sessionRow("0").closest(".sidebar-session-shell") as HTMLDivElement;
    vi.spyOn(firstShell, "getBoundingClientRect").mockReturnValue(rect(28));
    const transfer = dataTransfer();
    const dragOver = (): void => { fireEvent(firstShell, dragEvent("dragover", transfer)); };
    fireEvent.dragStart(sessionRow("1").closest(".sidebar-session-shell")!, { dataTransfer: transfer });
    dragOver();
    const settled = commits;
    for (let event = 0; event < 10; event += 1) dragOver();
    // React may call the hub once more before it sees the state is unchanged; never once per event.
    expect(commits - settled).toBeLessThanOrEqual(1);
  });

  it("starts a session in a machine's folder, or anywhere from the header", () => {
    const onNewSession = vi.fn();
    renderHub({ onNewSession });
    fireEvent.click(screen.getByRole("button", { name: "在这里新建会话: host-b" }));
    expect(onNewSession).toHaveBeenCalledWith({ hostId: "host-1" });
    fireEvent.click(screen.getByRole("button", { name: "新建会话" }));
    expect(onNewSession).toHaveBeenLastCalledWith();
  });

  it("marks the development build in the sidebar", () => {
    renderHub({ development: true });
    expect(screen.getByText("Dev")).toBeInTheDocument();
  });
});

describe("SessionHub folders", () => {
  const two = { ...manual, id: "manual-2", hostId: "host-2", remoteSessionId: "2", tmuxPane: "2", displayName: "2", cwd: "/srv/example-repo" };
  const lab: HostSnapshot = { ...host, host: { ...host.host, id: "host-2", displayName: "host-c", address: "192.0.2.30" }, sessions: [two] };
  const withFolder: SidebarProjectsState = { directories: [], expanded: ["folder:cb"], folders: [{ id: "cb", name: "Example Repo", items: ["manual-2"] }] };

  it("lists the user's folders first, holding sessions from any machine, then one folder per machine", () => {
    renderHub({ hosts: [host, lab], projects: withFolder });
    expect(folderNames()).toEqual(["Example Repo", "host-b", "host-c"]);
    expect(within(folder("Example Repo")).getByText("2")).toBeInTheDocument();
    expect(folder("host-c").querySelector(".sidebar-folder__count")).toBeNull();
    fireEvent.click(folderToggle("host-c"));
    expect(within(folder("host-c")).getByText("暂无会话")).toBeInTheDocument();
  });

  it("makes a new folder from the header, named so it can be typed over, and renames folders from their menu", () => {
    const onProjectsChange = vi.fn();
    renderHub({ onProjectsChange });
    fireEvent.click(screen.getByRole("button", { name: "新建文件夹" }));
    const field = screen.getByRole("textbox", { name: "文件夹名称" });
    expect(field).toHaveValue("新文件夹");
    fireEvent.change(field, { target: { value: "Moshi" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(folderNames()).toEqual(["Moshi", "host-b"]);
    const saved = onProjectsChange.mock.lastCall![0] as SidebarProjectsState;
    expect(saved.folders).toEqual([{ id: expect.stringMatching(/^f-/), name: "Moshi", items: [] }]);
    expect(saved.expanded).toEqual([`folder:${saved.folders![0].id}`]);
    expect(within(folder("Moshi")).getByText("把会话拖进来，或点 + 在这里新建会话")).toBeInTheDocument();

    // A machine's folder takes a name of its own; the host keeps its name.
    fireEvent.click(screen.getByRole("button", { name: "文件夹操作: host-b" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    const rename = screen.getByRole("textbox", { name: "文件夹名称" });
    fireEvent.change(rename, { target: { value: "实验室" } });
    fireEvent.keyDown(rename, { key: "Enter" });
    expect(folderNames()).toEqual(["Moshi", "实验室"]);
    expect((onProjectsChange.mock.lastCall![0] as SidebarProjectsState).hostFolderNames).toEqual({ "host-1": "实验室" });
  });

  it("moves a session into a folder and back from its menu, and a deleted folder gives its sessions back", () => {
    renderHub({ hosts: [host, lab], projects: { ...withFolder, expanded: ["folder:cb", "host:host-1"] } });
    fireEvent.contextMenu(sessionRow("1"), { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "移到「Example Repo」" }));
    expect(within(folder("Example Repo")).getAllByRole("button").map((button) => button.textContent)).toEqual(expect.arrayContaining([expect.stringContaining("1app"), expect.stringContaining("2example-repo")]));
    fireEvent.contextMenu(sessionRow("2"), { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "移回「host-c」" }));
    expect(folder("host-c").querySelector(".sidebar-folder__count")).toHaveTextContent("1");
    fireEvent.click(screen.getByRole("button", { name: "文件夹操作: Example Repo" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除文件夹" }));
    // host-b is open: its directory shows.
    expect(folderNames()).toEqual(["host-b", "app", "host-c"]);
    expect(folder("host-b").querySelector(".sidebar-folder__count")).toHaveTextContent("1");
  });

  it("drops a session onto a folder the user made, or back onto its own machine's, but not onto another machine's", () => {
    renderHub({ hosts: [host, lab], projects: { ...withFolder, expanded: ["host:host-1"] } });
    const transfer = dataTransfer();
    const shell = sessionRow("1").closest(".sidebar-session-shell") as HTMLElement;
    const otherMachine = folder("host-c").querySelector(".sidebar-folder__row") as HTMLElement;
    fireEvent.dragStart(shell, { dataTransfer: transfer });
    const refused = dragEvent("dragover", transfer);
    fireEvent(otherMachine, refused);
    expect(refused.defaultPrevented).toBe(false);
    const target = folder("Example Repo").querySelector(".sidebar-folder__row") as HTMLElement;
    fireEvent(target, dragEvent("dragover", transfer));
    expect(folder("Example Repo")).toHaveClass("sidebar-folder--drop-into");
    fireEvent(target, dragEvent("drop", transfer));
    expect(folder("Example Repo").querySelector(".sidebar-folder__count")).toHaveTextContent("2");
    expect(folder("host-b").querySelector(".sidebar-folder__count")).toBeNull();
  });

  it("ends the session drag once the sidebar takes the drop, for the terminal panes to let go", () => {
    renderHub({ hosts: [host, lab], projects: { ...withFolder, expanded: ["host:host-1"] } });
    const ended = vi.fn();
    const stop = onSessionDragEnd(ended);
    try {
      const transfer = dataTransfer();
      fireEvent.dragStart(sessionRow("1").closest(".sidebar-session-shell")!, { dataTransfer: transfer });
      const target = folder("Example Repo").querySelector(".sidebar-folder__row") as HTMLElement;
      fireEvent(target, dragEvent("dragover", transfer));
      expect(ended).not.toHaveBeenCalled();
      fireEvent(target, dragEvent("drop", transfer));
      expect(ended).toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("ends a sidebar session drag and clears its drop target when the sidebar collapses", () => {
    const props = { hosts: [host, lab], projects: { ...withFolder, expanded: ["host:host-1"] } };
    const { rerender } = renderHub(props);
    const ended = vi.fn();
    const stop = onSessionDragEnd(ended);
    try {
      const transfer = dataTransfer();
      const row = sessionRow("1").closest(".sidebar-session-shell")!;
      const target = folder("Example Repo").querySelector(".sidebar-folder__row")!;
      fireEvent.dragStart(row, { dataTransfer: transfer });
      fireEvent(target, dragEvent("dragover", transfer));
      expect(row).toHaveClass("sidebar-session-shell--dragging");
      expect(folder("Example Repo")).toHaveClass("sidebar-folder--drop-into");

      rerender(hubElement({ ...props, sidebarVisible: false }));
      expect(ended).toHaveBeenCalledOnce();
      expect(row).not.toHaveClass("sidebar-session-shell--dragging");
      expect(folder("Example Repo")).not.toHaveClass("sidebar-folder--drop-into");
    } finally {
      stop();
    }
  });

  it("starts a session in a folder the user made", () => {
    const onNewSession = vi.fn();
    renderHub({ hosts: [host, lab], projects: withFolder, onNewSession });
    fireEvent.click(screen.getByRole("button", { name: "在这里新建会话: Example Repo" }));
    expect(onNewSession).toHaveBeenCalledWith({ folderId: "cb" });
  });

  it("offers sync in a machine folder's menu, or connect for a machine disconnected by hand", () => {
    const onSyncHost = vi.fn();
    const onConnectHost = vi.fn();
    const disconnected = { ...lab, host: { ...lab.host, autoConnect: false }, runtimeState: "disconnected" as const };
    renderHub({ hosts: [host, disconnected], onSyncHost, onConnectHost });
    fireEvent.contextMenu(folderToggle("host-b"), { clientX: 80, clientY: 90 });
    fireEvent.click(screen.getByRole("menuitem", { name: "同步" }));
    expect(onSyncHost).toHaveBeenCalledWith("host-1");
    expect(folder("host-c")).toHaveClass("sidebar-folder--offline");
    expect(folder("host-c").querySelector(".sidebar-folder__row")).toHaveAttribute("title", "root@192.0.2.30 · 这台机器已手动断开");
    expect(folder("host-c").querySelector(".sidebar-machine__icon--off")).not.toBeNull();
    fireEvent.contextMenu(folderToggle("host-c"), { clientX: 80, clientY: 90 });
    expect(screen.queryByRole("menuitem", { name: "同步" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "连接" }));
    expect(onConnectHost).toHaveBeenCalledWith(disconnected.host);
  });

  it("moves a machine's folder by dragging it, which moves its host", () => {
    const onMoveHost = vi.fn();
    renderHub({ hosts: [host, lab], onMoveHost });
    const first = folder("host-b").querySelector(".sidebar-folder__row") as HTMLElement;
    vi.spyOn(first, "getBoundingClientRect").mockReturnValue(rect(30));
    const transfer = dataTransfer();
    fireEvent.dragStart(folder("host-c").querySelector(".sidebar-folder__row")!, { dataTransfer: transfer });
    fireEvent(first, dragEvent("dragover", transfer));
    expect(folder("host-b")).toHaveClass("sidebar-folder--drop-before");
    fireEvent(first, dragEvent("drop", transfer));
    expect(onMoveHost).toHaveBeenCalledWith("host-2", "host-1");
  });

  it("lists sessions the machine keeps that are not in the Hub yet, greyed at the end of its open folder, and adds one", async () => {
    const listHostSessions = vi.fn(async () => [
      { name: "1", windows: 1, attachedClients: 1 },
      { name: "moshihub", windows: 2, attachedClients: 0 },
    ]);
    const onAttachSession = vi.fn(async () => undefined);
    renderHub({ listHostSessions, onAttachSession });
    // Nothing is listed for a folded folder.
    expect(listHostSessions).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(folderToggle("host-b")); });
    expect(listHostSessions).toHaveBeenCalledWith("host-1");
    const waiting = within(folder("host-b")).getByRole("group", { name: "还没接入的 tmux · 1" });
    expect(waiting).toHaveTextContent("moshihubtmux · 2 个窗口接入");
    await act(async () => { fireEvent.click(within(waiting).getByRole("button", { name: "接入 moshihub" })); });
    expect(onAttachSession).toHaveBeenCalledWith(host.host, expect.objectContaining({ name: "moshihub" }));
  });

  it("lists a session not in the Hub in the folder of the directory it works in, when that is listed", async () => {
    const listHostSessions = vi.fn(async () => [
      { name: "here", windows: 1, attachedClients: 0, cwd: "/srv/app" },
      { name: "away", windows: 1, attachedClients: 0, cwd: "/opt/elsewhere" },
    ]);
    renderHub({ listHostSessions, onAttachSession: vi.fn(), projects: { directories: [], expanded: ["host:host-1"] } });
    const inDirectory = await within(folder("app")).findByRole("group", { name: "还没接入的 tmux · 1" });
    expect(inDirectory).toHaveTextContent("here");
    const atMachine = [...folder("host-b").querySelectorAll<HTMLElement>(".sidebar-unattached")].find((group) => !group.closest(".sidebar-directory"));
    expect(atMachine).toHaveTextContent("away");
  });

  it("hides unattached sessions from the previous SSH destination before the replacement list arrives", async () => {
    const listHostSessions = vi.fn()
      .mockResolvedValueOnce([{ name: "old-target", windows: 1, attachedClients: 0 }])
      .mockResolvedValueOnce([{ name: "new-target", windows: 1, attachedClients: 0 }]);
    const props = { listHostSessions, onAttachSession: vi.fn(async () => undefined), projects: { directories: [], expanded: ["host:host-1"] } };
    const { rerender } = renderHub(props);
    await screen.findByRole("button", { name: "接入 old-target" });
    rerender(hubElement({ ...props, hosts: [{ ...host, host: { ...host.host, sshPort: 2222 } }] }));
    expect(screen.queryByRole("button", { name: "接入 old-target" })).toBeNull();
    await screen.findByRole("button", { name: "接入 new-target" });
    expect(listHostSessions).toHaveBeenCalledTimes(2);
  });

  it("keeps the second same-name daemon terminal attachable when the first uses a legacy connection", async () => {
    const first = { name: "same", backend: "moshi", terminalId: "d0100000001", nameCollision: "primary", windows: 1, attachedClients: 0 } satisfies TmuxSessionInfo;
    const second = { ...first, terminalId: "d0100000002", nameCollision: "secondary" } satisfies TmuxSessionInfo;
    const legacy = { ...manual, provider: "moshi" as const, remoteSessionId: first.name, tmuxPane: first.name };
    const onAttachSession = vi.fn(async () => undefined);
    renderHub({
      hosts: [{ ...host, sessions: [legacy] }], projects: { directories: [], expanded: ["host:host-1"] },
      listHostSessions: vi.fn(async () => [first, second]), onAttachSession,
    });
    const attach = await screen.findByRole("button", { name: "接入 same · 000002" });
    expect(screen.queryByRole("button", { name: "接入 same · 000001" })).toBeNull();
    await act(async () => { fireEvent.click(attach); });
    expect(onAttachSession).toHaveBeenCalledWith(host.host, second);
  });

  it("shows the first few sessions not in the Hub, and the rest on request", async () => {
    const listHostSessions = vi.fn(async () => Array.from({ length: 12 }, (_, index) => ({ name: `t${index}`, windows: 1, attachedClients: 0 })));
    renderHub({ listHostSessions, onAttachSession: vi.fn(), projects: { directories: [], expanded: ["host:host-1"] } });
    const waiting = await within(folder("host-b")).findByRole("group", { name: "还没接入的 tmux · 12" });
    expect(within(waiting).getAllByRole("button", { name: /^接入 / })).toHaveLength(5);
    fireEvent.click(within(waiting).getByRole("button", { name: "其余 7 个" }));
    expect(within(waiting).getAllByRole("button", { name: /^接入 / })).toHaveLength(12);
  });

  it("hides a deleted session immediately and applies the replacement list across host snapshots", async () => {
    const daemonSession: SessionRecord = {
      ...manual,
      id: "manual-daemon",
      provider: "moshi",
      remoteSessionId: "moshihub-antigravity-3",
      tmuxPane: "moshihub-antigravity-3",
      displayName: "moshihub-antigravity-3",
    };
    const hostWithDaemon: HostSnapshot = { ...host, sessions: [daemonSession] };
    let resolveRefresh!: (value: TmuxSessionInfo[]) => void;
    const unattached = { name: "already-unattached", windows: 1, attachedClients: 0 };
    const listHostSessions = vi.fn()
      .mockResolvedValueOnce([{ ...unattached, name: daemonSession.remoteSessionId, backend: "moshi" }, unattached])
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));
    const onAttachSession = vi.fn(async () => undefined);
    const shared = {
      projects: { directories: [], expanded: ["host:host-1"] },
      listHostSessions,
      onAttachSession,
    };
    const view = renderHub({ ...shared, hosts: [hostWithDaemon] });
    await screen.findByRole("button", { name: "接入 already-unattached" });

    view.rerender(hubElement({ ...shared, hosts: [{ ...host, sessions: [] }] }));
    // Even while the background refresh is still pending, the deleted session does not flash as unattached.
    expect(screen.queryByRole("button", { name: `接入 ${daemonSession.remoteSessionId}` })).toBeNull();
    expect(screen.getByRole("button", { name: "接入 already-unattached" })).toBeInTheDocument();
    view.rerender(hubElement({ ...shared, hosts: [{ ...host, sessions: [], lastSyncedAt: "2026-12-03T08:00:05Z" }] }));
    expect(listHostSessions).toHaveBeenCalledTimes(2);
    await act(async () => { resolveRefresh([{ ...unattached, name: "newly-discovered" }]); });
    expect(screen.getByRole("button", { name: "接入 newly-discovered" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "接入 already-unattached" })).toBeNull();
  });

  it("keeps a removal refresh when an older periodic list resolves afterwards", async () => {
    vi.useFakeTimers();
    try {
      const pending: Array<(value: TmuxSessionInfo[]) => void> = [];
      const listHostSessions = vi.fn(() => new Promise<TmuxSessionInfo[]>((resolve) => pending.push(resolve)));
      const props = { listHostSessions, onAttachSession: vi.fn(), projects: { directories: [], expanded: ["host:host-1"] } };
      const view = renderHub(props);
      await act(async () => { pending[0]([]); });
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      view.rerender(hubElement({ ...props, hosts: [{ ...host, sessions: [] }] }));
      expect(listHostSessions).toHaveBeenCalledTimes(3);

      const terminal = { name: "new", windows: 1, attachedClients: 0 };
      await act(async () => { pending[2]([terminal]); });
      await act(async () => { pending[1]([{ ...terminal, name: manual.remoteSessionId }]); });
      expect(screen.getByRole("button", { name: "接入 new" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: `接入 ${manual.remoteSessionId}` })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards a pending removal refresh after the hub unmounts", async () => {
    let resolveRefresh!: (value: TmuxSessionInfo[]) => void;
    const listHostSessions = vi.fn().mockResolvedValueOnce([])
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));
    const props = { listHostSessions, onAttachSession: vi.fn(), projects: { directories: [], expanded: ["host:host-1"] } };
    const view = renderHub(props);
    await act(async () => {});
    view.rerender(hubElement({ ...props, hosts: [{ ...host, sessions: [] }] }));
    expect(listHostSessions).toHaveBeenCalledTimes(2);
    view.unmount();

    const replacement = [{ name: "late", windows: 1, attachedClients: 0 }];
    // React can silently ignore a setter after unmount. Check that the stale list never reaches validation before setListed.
    const isArray = vi.spyOn(Array, "isArray");
    try {
      await act(async () => { resolveRefresh(replacement); });
      expect(isArray).not.toHaveBeenCalledWith(replacement);
    } finally {
      isArray.mockRestore();
    }
  });

  it.each(["removed", "edited"])("drops a pending removal refresh when the host is %s", async (change) => {
    let resolveRefresh!: (value: TmuxSessionInfo[]) => void;
    const listHostSessions = vi.fn().mockResolvedValueOnce([])
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));
    const props = { listHostSessions, onAttachSession: vi.fn(), projects: { directories: [], expanded: ["host:host-1"] } };
    const view = renderHub(props);
    await act(async () => {});
    const emptied = { ...host, sessions: [] };
    view.rerender(hubElement({ ...props, hosts: [emptied] }));
    const offline = { ...emptied, runtimeState: "offline" as const };
    const edited = { ...offline, host: { ...offline.host, sshPort: 2222 } };
    view.rerender(hubElement({ ...props, hosts: change === "removed" ? [] : [edited] }));
    // The original destination can return while the old read is still in flight.
    view.rerender(hubElement({ ...props, hosts: [offline] }));
    await act(async () => { resolveRefresh([{ name: "stale", windows: 1, attachedClients: 0 }]); });
    expect(listHostSessions).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "接入 stale" })).toBeNull();
  });
});

describe("SessionHub header and project actions", () => {
  it("places the search icon and collapse control side by side in the titlebar", () => {
    const onSearch = vi.fn();
    const onCollapseSidebar = vi.fn();
    const props = { onSearch, onCollapseSidebar };
    const { rerender } = renderHub(props);
    const panel = screen.getByRole("region", { name: "侧栏" });
    const titlebar = within(panel.querySelector<HTMLElement>(".session-hub__titlebar")!);
    const search = titlebar.getByRole("button", { name: "搜索" });
    const collapse = titlebar.getByRole("button", { name: "隐藏侧栏" });
    expect(search).toHaveClass("session-hub__header-button", "session-hub__search");
    expect(search).toHaveAttribute("aria-keyshortcuts", "Meta+K");
    expect(search).toHaveAttribute("title", "搜索（⌘K）");
    expect(search.querySelector("svg")).toHaveAttribute("width", "15");
    expect(search).toHaveTextContent(/^$/);
    expect(search.previousElementSibling).toHaveTextContent("ELO");
    expect(search.nextElementSibling).toBe(collapse);
    expect(panel.querySelector(".sidebar-search")).toBeNull();
    fireEvent.click(search);
    fireEvent.click(collapse);
    expect(onSearch).toHaveBeenCalledOnce();
    expect(onCollapseSidebar).toHaveBeenCalledOnce();
    expect(within(panel).queryByRole("navigation")).toBeNull();

    rerender(hubElement({ ...props, sidebarVisible: false }));
    expect(titlebar.queryByRole("button", { name: "隐藏侧栏" })).toBeNull();
  });

  it("removes anchored portals on collapse and keeps them closed when the sidebar reopens", () => {
    const { rerender } = renderHub();
    fireEvent.contextMenu(folderToggle("host-b"));
    expect(screen.getByRole("menu", { name: "文件夹操作" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "侧栏视图设置" }));
    expect(screen.getByRole("dialog", { name: "侧栏视图设置" })).toBeInTheDocument();

    rerender(hubElement({ sidebarVisible: false }));
    expect(screen.queryByRole("menu", { name: "文件夹操作" })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "侧栏视图设置" })).toBeNull();
    rerender(hubElement());
    expect(screen.queryByRole("menu", { name: "文件夹操作" })).toBeNull();
    expect(screen.getByRole("button", { name: "侧栏视图设置" })).toHaveAttribute("aria-expanded", "false");
  });

  it("reveals the current session from the Projects header, opening its folder", () => {
    const { rerender } = renderHub({ revealSessions: false });
    rerender(hubElement({ revealSessions: false, selectedSessionId: manual.id }));
    expect(folderToggle("host-b")).toHaveAttribute("aria-expanded", "false");
    expect(folder("host-b")).toHaveClass("sidebar-folder--current");
    fireEvent.click(within(screen.getByRole("region", { name: "项目" })).getByRole("button", { name: "在侧栏定位当前会话" }));
    expect(folderToggle("host-b")).toHaveAttribute("aria-expanded", "true");
    expect(sessionRow("1").closest(".sidebar-session-shell")).toHaveClass("sidebar-session-shell--flash");
  });
});

function renderHub(overrides: Record<string, unknown> = {}): ReturnType<typeof render> {
  return render(hubElement(overrides));
}

function hubElement(overrides: Record<string, unknown> = {}): React.JSX.Element {
  return <Harness overrides={overrides} />;
}

/** Holds the folders the way the app does: the hub reports changes, the owner keeps them. */
function Harness({ overrides }: { overrides: Record<string, unknown> }): React.JSX.Element {
  const [projects, setProjects] = useState<SidebarProjectsState>((overrides.projects as SidebarProjectsState | undefined) ?? { directories: [], expanded: [] });
  return (
    <SessionHub
      hosts={[host]}
      language="zh-CN"
      onSelectSession={vi.fn()}
      onMoveHost={vi.fn()}
      onDeleteSession={vi.fn()}
      onMoveSession={vi.fn()}
      onSyncHost={vi.fn()}
      onConnectHost={vi.fn()}
      onNewSession={vi.fn()}
      onSearch={vi.fn()}
      onOpenSettings={vi.fn()}
      {...overrides}
      projects={projects}
      onProjectsChange={(next) => {
        setProjects(next);
        (overrides.onProjectsChange as ((value: SidebarProjectsState) => void) | undefined)?.(next);
      }}
    />
  );
}


describe("hookless Agent sidebar rows", () => {
  it.each([
    ["zh-CN", "opencode", "状态未知", "这个 Agent 不向 Moshi 报告状态。"],
    ["en", "kiro", "Status unknown", "This Agent does not report its state to Moshi."],
  ])("shows unknown turn state and its explanation in %s for %s", (language, agentType, label, explanation) => {
    renderHub({ language, projects: { directories: [], expanded: ["host:host-1"] }, selectedSessionId: manual.id, hosts: [{ ...host, sessions: [{ ...manual, agentType, runtimeState: "waiting", attentionType: "permission" }] }], unreadCompletedSessionIds: new Set([manual.id]) });
    const shown = sessionRow("1");
    expect(shown).toHaveTextContent(label);
    expect(within(shown).getByTitle(explanation)).toHaveTextContent(label);
    expect(shown.querySelector(".sidebar-session__state--waiting")).toBeNull();
    expect(shown.closest(".sidebar-session-shell")?.querySelector(".sidebar-session__unread")).toBeNull();
  });
});

it.each([
 ["zh-CN","等回答","程序报告（OSC 7501）"],
 ["en","Question","Reported by program (OSC 7501)"],
] as const)("shows a hookless agent's reported question and source in %s",(language,label,source)=>{
 renderHub({language,projects:{directories:[],expanded:["host:host-1"]},selectedSessionId:manual.id,hosts:[{...host,sessions:[{...manual,agentType:"pi",runtimeState:"waiting",attentionType:"question",turnStateSource:"program-status",programStatus:{state:"blocked",kind:"question",active:true,seq:2,observedAt:1000,stateSince:1000,app:"pi"}}]}]});
 const shown=sessionRow("1");expect(shown).toHaveTextContent(label);
 expect(shown.querySelector(".sidebar-session__state")?.getAttribute("title")).toContain(source);
 expect(shown).not.toHaveTextContent(language==="zh-CN"?"状态未知":"Status unknown");
});

describe("sidebar scoped ordering", () => {
  const opened = { directories: [], expanded: ["host:host-1"] };
  const second = { ...manual, id: "s2", displayName: "second", tmuxPane: "second", remoteSessionId: "second" };
  const other = { ...manual, id: "outside", displayName: "outside", tmuxPane: "outside", remoteSessionId: "outside", cwd: "/srv/other" };
  const chat = { id: "c", hostId: "host-1", cwd: "/srv/app", agent: "codex" as const, title: "conversation", status: "idle" as const, createdAt: "2026-11-20T00:00:00Z" };
  const chats = { list: [chat], onSelect: vi.fn(), onEnd: vi.fn(), onDelete: vi.fn() };
  const shell = (name: string): HTMLElement => sessionRow(name).closest<HTMLElement>(".sidebar-session-shell")!;
  const header = (name: string): HTMLElement => folder(name).querySelector<HTMLElement>(".sidebar-folder__row")!;
  const names = (name: string): string[] => [...folder(name).querySelectorAll(".sidebar-session__name")].map((row) => row.textContent!);
  const start = (source: HTMLElement, target: HTMLElement, edge: "before" | "after" = "before") => {
    const transfer = dataTransfer();
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue(rect(30));
    fireEvent.dragStart(source, { dataTransfer: transfer });
    fireEvent(target, dragEvent("dragover", transfer, edge === "before" ? 5 : 25));
    return transfer;
  };
  const drop = (target: HTMLElement, transfer: ReturnType<typeof dataTransfer>, edge: "before" | "after" = "before") => fireEvent(target, dragEvent("drop", transfer, edge === "before" ? 5 : 25));
  const menu = (target: HTMLElement) => { fireEvent.contextMenu(target); return screen.getByRole("menu"); };

  it("reorders mixed terminal/chat rows in both directions and freezes directory order while syncing the backend", () => {
    const onProjectsChange = vi.fn(), onMoveSession = vi.fn();
    const hosts = [{ ...host, sessions: [manual, other, second] }];
    const result = renderHub({ hosts, projects: opened, chats, onProjectsChange, onMoveSession });
    const transfer = start(shell("conversation"), shell("1"));
    expect(shell("1")).toHaveClass("sidebar-session-shell--drop-before");
    drop(shell("1"), transfer);
    expect(names("app")).toEqual(["conversation", "1", "second"]);
    expect(onProjectsChange).toHaveBeenLastCalledWith(expect.objectContaining({
      directoryOrders: { "host-1": ["/srv/app", "/srv/other"] },
      sessionOrders: { "host-1\0/srv/app": ["chat:c", "session:manual-1", "session:s2"] },
    }));
    const move = start(shell("second"), shell("conversation"));
    drop(shell("conversation"), move);
    expect(names("app")).toEqual(["second", "conversation", "1"]);
    expect(onMoveSession).toHaveBeenLastCalledWith("s2", "manual-1");
    result.rerender(hubElement({ hosts: [{ ...host, sessions: [second, other, manual] }], projects: opened, chats, onProjectsChange, onMoveSession }));
    expect(folderNames()).toEqual(["host-b", "app", "other"]);
    expect(names("app")).toEqual(["second", "conversation", "1"]);
  });

  it("rejects misleading same-host cross-directory drops and clears item insertion lines on leave", () => {
    const onProjectsChange = vi.fn(), onMoveSession = vi.fn();
    renderHub({ hosts: [{ ...host, sessions: [manual, second, other] }], projects: opened, onProjectsChange, onMoveSession });
    const transfer = start(shell("second"), shell("1"));
    fireEvent(shell("1"), new MouseEvent("dragleave", { bubbles: true, relatedTarget: sessionRow("1") }));
    expect(shell("1")).toHaveClass("sidebar-session-shell--drop-before");
    fireEvent.dragLeave(shell("1"), { relatedTarget: null });
    expect(shell("1")).not.toHaveClass("sidebar-session-shell--drop-before");
    const over = dragEvent("dragover", transfer);
    fireEvent(shell("outside"), over);
    expect(over.defaultPrevented).toBe(false);
    expect(shell("outside")).not.toHaveClass("sidebar-session-shell--drop-before");
    drop(shell("outside"), transfer);
    expect(onProjectsChange).not.toHaveBeenCalled();
    expect(onMoveSession).not.toHaveBeenCalled();
  });

  it("reorders directories with before/after drops and menu actions, clearing indicators on leave", () => {
    const onProjectsChange = vi.fn();
    renderHub({ hosts: [{ ...host, sessions: [manual, other] }], projects: opened, onProjectsChange });
    const transfer = start(header("other"), header("app"));
    expect(folder("app")).toHaveClass("sidebar-folder--drop-before");
    fireEvent.dragLeave(header("app"), { relatedTarget: null });
    expect(folder("app")).not.toHaveClass("sidebar-folder--drop-before");
    drop(header("app"), transfer);
    expect(folderNames()).toEqual(["host-b", "other", "app"]);
    let context = menu(folderToggle("other"));
    expect(within(context).getByRole("menuitem", { name: "上移" })).toBeDisabled();
    fireEvent.click(within(context).getByRole("menuitem", { name: "下移" }));
    expect(folderNames()).toEqual(["host-b", "app", "other"]);
    context = menu(folderToggle("other"));
    expect(within(context).getByRole("menuitem", { name: "下移" })).toBeDisabled();
    fireEvent.click(within(context).getByRole("menuitem", { name: "上移" }));
    const after = start(header("other"), header("app"), "after");
    expect(folder("app")).toHaveClass("sidebar-folder--drop-after");
    drop(header("app"), after, "after");
    expect(folderNames()).toEqual(["host-b", "app", "other"]);
    expect(onProjectsChange).toHaveBeenLastCalledWith(expect.objectContaining({ directoryOrders: { "host-1": ["/srv/app", "/srv/other"] } }));
  });

  it("rejects directory reordering onto another host", () => {
    const remote = { ...host, host: { ...host.host, id: "h2", displayName: "remote" }, sessions: [{ ...other, hostId: "h2" }] };
    const onProjectsChange = vi.fn();
    renderHub({ hosts: [host, remote], projects: { ...opened, expanded: ["host:host-1", "host:h2"] }, onProjectsChange });
    const transfer = start(header("app"), header("other"));
    expect(folder("other").className).not.toMatch(/drop-/);
    drop(header("other"), transfer);
    expect(onProjectsChange).not.toHaveBeenCalled();
  });

  it("reorders hosts from icons and across expanded sections, with menu boundaries and English labels", () => {
    const remote = { ...host, host: { ...host.host, id: "h2", displayName: "remote" }, sessions: [{ ...other, hostId: "h2" }] };
    const onMoveHost = vi.fn();
    renderHub({ language: "en", hosts: [host, remote], projects: { ...opened, expanded: ["host:host-1", "host:h2"] }, onMoveHost });
    const icon = header("remote").querySelector<HTMLElement>("svg")!;
    const transfer = start(icon, folder("host-b"));
    expect(folder("host-b")).toHaveClass("sidebar-folder--drop-before");
    fireEvent.dragLeave(folder("host-b"), { relatedTarget: null });
    expect(folder("host-b")).not.toHaveClass("sidebar-folder--drop-before");
    // A child directory header still lets host drops reach the host section.
    drop(header("app"), transfer);
    expect(onMoveHost).toHaveBeenLastCalledWith("h2", "host-1");
    let context = menu(folderToggle("host-b"));
    expect(within(context).getByRole("menuitem", { name: "Move Up" })).toBeDisabled();
    fireEvent.click(within(context).getByRole("menuitem", { name: "Move Down" }));
    expect(onMoveHost).toHaveBeenLastCalledWith("host-1", undefined);
    context = menu(folderToggle("remote"));
    expect(within(context).getByRole("menuitem", { name: "Move Down" })).toBeDisabled();
    fireEvent.click(within(context).getByRole("menuitem", { name: "Move Up" }));
    expect(onMoveHost).toHaveBeenLastCalledWith("h2", "host-1");
  });

  it("moves sessions and chats by menu and disables actions at the mixed container boundaries", () => {
    renderHub({ hosts: [{ ...host, sessions: [manual, second] }], projects: opened, chats });
    let context = menu(sessionRow("1"));
    expect(within(context).getByRole("menuitem", { name: "上移" })).toBeDisabled();
    fireEvent.click(within(context).getByRole("menuitem", { name: "下移" }));
    expect(names("app")).toEqual(["second", "1", "conversation"]);
    context = menu(sessionRow("conversation"));
    expect(within(context).getByRole("menuitem", { name: "下移" })).toBeDisabled();
    fireEvent.click(within(context).getByRole("menuitem", { name: "上移" }));
    expect(names("app")).toEqual(["second", "conversation", "1"]);
  });

  it("honors mixed user-folder order and reorders folders and their items via menus and drops", () => {
    const projects = { ...opened, expanded: ["host:host-1", "folder:f1", "folder:f2"], folders: [
      { id: "f1", name: "First", items: ["chat:c", manual.id] }, { id: "f2", name: "Last", items: [] },
    ] };
    renderHub({ projects, chats });
    expect(names("First")).toEqual(["conversation", "1"]);
    let context = menu(sessionRow("1"));
    fireEvent.click(within(context).getByRole("menuitem", { name: "上移" }));
    expect(names("First")).toEqual(["1", "conversation"]);
    const transfer = start(shell("conversation"), shell("1"));
    drop(shell("1"), transfer);
    expect(names("First")).toEqual(["conversation", "1"]);
    context = menu(folderToggle("First"));
    expect(within(context).getByRole("menuitem", { name: "上移" })).toBeDisabled();
    fireEvent.click(within(context).getByRole("menuitem", { name: "下移" }));
    expect(folderNames().slice(0, 2)).toEqual(["Last", "First"]);
    context = menu(folderToggle("First"));
    expect(within(context).getByRole("menuitem", { name: "下移" })).toBeDisabled();
    fireEvent.click(within(context).getByRole("menuitem", { name: "上移" }));
    const folders = start(header("First"), header("Last"), "after");
    drop(header("Last"), folders, "after");
    expect(folderNames().slice(0, 2)).toEqual(["Last", "First"]);
  });

  it("files items in user folders and permits returns only to their natural host directory", () => {
    const projects = { ...opened, expanded: ["host:host-1", "folder:f"], folders: [{ id: "f", name: "Saved", items: [] }] };
    renderHub({ hosts: [{ ...host, sessions: [manual, second, other] }], projects, chats });
    let transfer = start(shell("conversation"), header("Saved"));
    expect(folder("Saved")).toHaveClass("sidebar-folder--drop-into");
    drop(header("Saved"), transfer);
    expect(names("Saved")).toEqual(["conversation"]);
    transfer = start(shell("conversation"), header("other"));
    expect(folder("other")).not.toHaveClass("sidebar-folder--drop-into");
    drop(header("other"), transfer);
    expect(names("Saved")).toEqual(["conversation"]);
    transfer = start(shell("conversation"), header("app"));
    expect(folder("app")).toHaveClass("sidebar-folder--drop-into");
    drop(header("app"), transfer);
    expect(names("Saved")).toEqual([]);
    expect(names("app")).toContain("conversation");
    // Returning directly to an item inserts the filed chat among its natural peers.
    transfer = start(shell("conversation"), header("Saved"));
    drop(header("Saved"), transfer);
    transfer = start(shell("conversation"), shell("1"));
    drop(shell("1"), transfer);
    expect(names("app")[0]).toBe("conversation");
  });
});

it.each([
  ["working", undefined, "工作中"],
  ["waiting", "permission", "等批准"],
  ["waiting", "question", "等回答"],
  ["waiting", undefined, "等待输入"],
] as const)("shows live %s/%s above unread completion", (runtimeState, attentionType, label) => {
  const session = { ...manual, agentType: "claude", runtimeState, attentionType };
  expect(runtimeLabel(session, "zh-CN", true, true)).toBe(label);
  renderHub({ language: "zh-CN", projects: { directories: [], expanded: ["host:host-1"] }, hosts: [{ ...host, sessions: [session] }], unreadCompletedSessionIds: new Set([session.id]) });
  const row = sessionRow("1");
  expect(row).toHaveTextContent(label);
  expect(row).not.toHaveTextContent("已完成");
  expect(row.querySelector(`.sidebar-session__state--${runtimeState}`)).toBeTruthy();
});
