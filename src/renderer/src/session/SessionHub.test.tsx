// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot, SessionRecord, SidebarProjectsState, TmuxSessionInfo } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import type { WorktreeOverview } from "../../../shared/worktrees";
import { activityChannels, type SessionTitlesSnapshot } from "../../../shared/activity";
import { acknowledgeVisibleChat } from "../activity/activity-focus";
import { resetActivityStoreForTests } from "../activity/activity-store";
import { SessionRuntimeContext, SessionRuntimeStore } from "../app/session-runtime";
import { resetSessionTitlesForTests } from "./use-session-titles";
import { BotCompanionIcon, InboxIcon, PlusIcon, SlidersIcon } from "../shell/icons";
import { SESSION_DRAG_TYPE, endSessionDrag, onSessionDragEnd } from "../terminal/session-drag";
import { SessionHub, runtimeLabel, type SessionHubProps } from "./SessionHub";
import { projectKey } from "./projects";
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

const mac: HostSnapshot = {
  ...host,
  host: { ...host.host, id: "mac", displayName: "Laptop", address: "127.0.0.1", username: "me" },
  sessions: [{ ...manual, hostId: "mac", id: "local", displayName: "Local shell", cwd: "/Users/me/app" }],
};
const waiting: SessionRecord = {
  ...manual, id: "deploy", displayName: "Deploy", agentType: "claude", runtimeState: "waiting", attentionType: "permission",
};
const chat: StructuredChatSummary = {
  id: "c", hostId: "host-1", cwd: "/srv/app", agent: "codex", title: "Review changes",
  createdAt: "2026-11-20T00:00:00Z", status: "idle",
};
const projectChats = (list: StructuredChatSummary[] = [chat]) => ({
  list, onSelect: vi.fn(), onEnd: vi.fn(), onDelete: vi.fn(),
});
const dailyChatSection = <section aria-label="日常聊天"><button type="button">读书笔记</button></section>;

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  });
  resetActivityStoreForTests();
  resetSessionTitlesForTests();
});
afterEach(() => {
  cleanup();
  endSessionDrag();
  resetSessionTitlesForTests();
  vi.unstubAllGlobals();
});

type HubOverrides = Partial<SessionHubProps>;

const styles = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
const hubStyles = styles("./session-hub.css");
const statusStyles = styles("../shell/redesign-tokens.css");

/** Keep project edits across renders as the parent does in the app. */
function Harness({ projects: initial, onProjectsChange, ...props }: HubOverrides): React.JSX.Element {
  const [projects, setProjects] = useState<SidebarProjectsState>(initial ?? { directories: [], expanded: [] });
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
      {...props}
      projects={projects}
      onProjectsChange={(next) => {
        setProjects(next);
        onProjectsChange?.(next);
      }}
    />
  );
}

function renderHub(props: HubOverrides = {}) {
  const { rerender, unmount } = render(<Harness {...props} />);
  return { unmount, rerender: (next: HubOverrides) => rerender(<Harness {...props} {...next} />) };
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const toggle = (name = "app ☁ host-b") => button(name);
const group = (name?: string) => toggle(name).closest<HTMLElement>(".flat-project-group")!;
const row = (title: string) => screen.getByText(title, { selector: ".flat-project-row__title" }).closest<HTMLButtonElement>(".flat-project-row")!;
const titles = (name?: string) => [...group(name).querySelectorAll(".flat-project-row__title")].map((node) => node.textContent);
const menuItem = (name: string | RegExp) => screen.getByRole("menuitem", { name });

function contextMenu(target: HTMLElement, name: string) {
  fireEvent.contextMenu(target, { clientX: 40, clientY: 50 });
  return within(screen.getByRole("menu", { name }));
}

function openHostMenu() {
  const directory = contextMenu(toggle(), "目录操作");
  fireEvent.click(directory.getByRole("menuitem", { name: /文件夹操作 · host-b/ }));
  return within(screen.getByRole("menu", { name: "文件夹操作" }));
}

describe("SessionHub navigation", () => {
  it("defaults to four Work actions with view settings, inbox and quick create in the workspace header", () => {
    const onNewSession = vi.fn(), onSearch = vi.fn(), onToggleBoard = vi.fn();
    renderHub({ onNewSession, onSearch, onToggleBoard, onOpenBots: vi.fn(), dailyChatSection, boardOpen: true });
    const nav = within(document.querySelector<HTMLElement>(".sidebar-nav-list")!);
    const actions = nav.getAllByRole("button");
    expect(actions).toEqual([button("新建任务"), button("搜索"), button("工作区看板"), button("Bot")]);
    expect(actions[0]).toContainHTML(renderToStaticMarkup(<PlusIcon size={16} />));
    expect(actions[1]).toHaveTextContent("⌘K");
    expect(actions[2]).toHaveTextContent("⇧⌘B");
    expect(actions[2]).toHaveAttribute("aria-current", "page");
    expect(actions[3]).toContainHTML(renderToStaticMarkup(<BotCompanionIcon size={16} />));
    fireEvent.click(actions[0]);
    fireEvent.click(actions[1]);
    fireEvent.click(actions[2]);
    expect(onNewSession).toHaveBeenCalledExactlyOnceWith();
    expect(onSearch).toHaveBeenCalledOnce();
    expect(onToggleBoard).toHaveBeenCalledOnce();

    const header = screen.getByText("工作区").closest<HTMLElement>(".sidebar-workspaces-head")!;
    const tools = within(header).getAllByRole("button");
    expect(tools).toEqual([button("侧栏视图设置"), button("查看收件箱"), button("添加项目或任务")]);
    expect(tools[0]).toContainHTML(renderToStaticMarkup(<SlidersIcon size={15} />));
    expect(tools[1]).toContainHTML(renderToStaticMarkup(<InboxIcon size={15} />));
    expect(tools[2]).toContainHTML(renderToStaticMarkup(<PlusIcon size={15} />));
    expect(header).toHaveTextContent(/^工作区$/);
    expect(screen.getByRole("region", { name: "项目" })).toContainElement(group());
    expect(screen.queryByRole("region", { name: "日常聊天" })).toBeNull();
  });

  it("shows only Chat actions and the daily list even when a Bot and project chats exist", () => {
    const chatActions = { onNewChat: vi.fn(), onOpenPlugins: vi.fn(), draftActive: true };
    const bots = { count: 1, listRef: vi.fn(), actionsRef: vi.fn() };
    const onSearch = vi.fn();
    renderHub({ appMode: "chat", dailyChatSection, chatActions, onSearch, chats: projectChats(), bots, botActive: true });
    const list = screen.getByRole("region", { name: "日常聊天" });
    const nav = document.querySelector<HTMLElement>(".sidebar-nav-list")!;
    expect(within(nav).getAllByRole("button")).toEqual([button("新建"), button("搜索"), button("插件与知识库")]);
    expect(button("新建")).toHaveAttribute("aria-current", "page");
    expect(button("搜索")).toHaveTextContent("⌘K");
    expect(nav.nextElementSibling).toBe(list);
    expect(within(list).getByRole("button", { name: "读书笔记" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "项目" })).toBeNull();
    expect(document.querySelector(".sidebar-workspaces-head, .flat-project-group, .sidebar-bots-subview")).toBeNull();
    expect(screen.queryByText("Bot")).toBeNull();
    expect(bots.listRef).not.toHaveBeenCalled();
    fireEvent.click(button("新建"));
    fireEvent.click(button("搜索"));
    fireEvent.click(button("插件与知识库"));
    expect(chatActions.onNewChat).toHaveBeenCalledOnce();
    expect(onSearch).toHaveBeenCalledOnce();
    expect(chatActions.onOpenPlugins).toHaveBeenCalledOnce();
  });

  it("opens Bot and Autopilot as a Work subview and returns to projects", () => {
    const bots = { count: 2, listRef: vi.fn(), actionsRef: vi.fn() };
    const onOpenBots = vi.fn();
    const onBackFromBots = vi.fn();
    const onOpenAutopilot = vi.fn();
    renderHub({ bots, onOpenBots, onBackFromBots, onOpenAutopilot, autopilotBadge: 1, dailyChatSection });
    expect(button("Bot").querySelector(".sidebar-nav-item__dot")).toBeInTheDocument();
    fireEvent.click(button("Bot"));
    expect(onOpenBots).toHaveBeenCalledOnce();
    expect(document.querySelector(".sidebar-brand-row")).toBeNull();
    expect(bots.listRef).toHaveBeenCalledWith(expect.any(HTMLDivElement));
    expect(bots.actionsRef).toHaveBeenCalledWith(expect.any(HTMLDivElement));
    expect(screen.queryByRole("region", { name: "项目" })).toBeNull();
    expect(screen.queryByRole("region", { name: "日常聊天" })).toBeNull();
    expect(button("Autopilot").querySelector(".sidebar-nav-item__dot")).toBeInTheDocument();
    fireEvent.click(button("Autopilot"));
    expect(onOpenAutopilot).toHaveBeenCalledOnce();
    fireEvent.click(button("← 返回工作区"));
    expect(onBackFromBots).toHaveBeenCalledOnce();
    expect(group()).toBeInTheDocument();
    expect(bots.listRef.mock.lastCall?.[0]).toBeNull();
  });

  it("selects Autopilot runs and highlights the selection only while Autopilot is active", () => {
    const onOpenBots = vi.fn();
    const onOpenAutopilot = vi.fn();
    const onSelectAutopilotRun = vi.fn();
    const { rerender } = renderHub({
      botActive: true,
      onOpenBots,
      onOpenAutopilot,
      onSelectAutopilotRun,
      autopilotRuns: [
        { id: "review", title: "检查变更", state: "waiting_approval", stateLabel: "等待审批", tone: "warn" },
        { id: "fix", title: "修复构建", state: "running", stateLabel: "执行中", tone: "active" },
      ],
      activeAutopilotRunId: "review",
    });
    const bot = button("Bot");
    const autopilot = button("Autopilot");
    expect(bot).toHaveAttribute("aria-current", "page");
    expect(bot).toHaveClass("sidebar-bots-subview__title--active");
    expect(autopilot).not.toHaveAttribute("aria-current");
    expect(autopilot.querySelector(".sidebar-nav-item__dot")).toBeNull();
    const region = screen.getByRole("region", { name: "Autopilot" });
    expect(autopilot).toHaveAttribute("aria-expanded", "false");
    expect(within(region).queryByRole("button", { name: "检查变更 等待审批" })).toBeNull();
    fireEvent.click(autopilot);
    expect(onOpenAutopilot).toHaveBeenCalledOnce();
    expect(autopilot).toHaveAttribute("aria-expanded", "true");
    const review = within(region).getByRole("button", { name: "检查变更 等待审批" });
    const fix = within(region).getByRole("button", { name: "修复构建 执行中" });
    expect(review).not.toHaveClass("sidebar-autopilot-item--active");
    expect(review.querySelector(".sidebar-autopilot-item__dot")).toHaveAttribute("data-tone", "warn");
    expect(fix.querySelector(".sidebar-autopilot-item__dot")).toHaveAttribute("data-tone", "active");
    expect(within(region).queryByText("还没有自治任务")).toBeNull();
    fireEvent.click(fix);
    expect(onSelectAutopilotRun).toHaveBeenCalledExactlyOnceWith("fix");
    expect(onOpenAutopilot).toHaveBeenCalledOnce();

    rerender({ autopilotActive: true, activeAutopilotRunId: "fix" });
    expect(bot).not.toHaveAttribute("aria-current");
    expect(autopilot).toHaveAttribute("aria-current", "page");
    expect(autopilot).toHaveClass("sidebar-bots-subview__title--active");
    expect(fix).toHaveClass("sidebar-autopilot-item--active");
    expect(review).not.toHaveClass("sidebar-autopilot-item--active");
    fireEvent.click(bot);
    expect(onOpenBots).toHaveBeenCalledExactlyOnceWith();
  });

  it("falls back to opening Autopilot when create and select handlers are unavailable", () => {
    const onOpenAutopilot = vi.fn();
    const { rerender } = renderHub({ language: "en", autopilotActive: true, onOpenAutopilot });
    expect(screen.queryByText("No Autopilot tasks yet")).toBeNull();
    fireEvent.click(button("New Autopilot task"));
    expect(onOpenAutopilot).toHaveBeenCalledOnce();
    expect(screen.getByText("No Autopilot tasks yet")).toBeVisible();
    rerender({
      autopilotRuns: [{ id: "build", title: "Build", state: "queued", stateLabel: "Queued", tone: "active" }],
    });
    fireEvent.click(button("Build Queued"));
    expect(onOpenAutopilot).toHaveBeenCalledTimes(2);
  });

  it("switches between two tabs and shows the orange Work badge only while in Chat", () => {
    render(<style>{hubStyles}</style>);
    const onChangeAppMode = vi.fn();
    const { rerender } = renderHub({ onChangeAppMode, dailyChatSection, hosts: [{ ...host, sessions: [waiting] }] });
    const tabs = within(screen.getByRole("tablist", { name: "模式切换" }));
    const chatTab = tabs.getByRole("tab", { name: "Chat", selected: false });
    const workTab = tabs.getByRole("tab", { name: "Work", selected: true });
    expect(tabs.getAllByRole("tab")).toEqual([chatTab, workTab]);
    const badge = () => workTab.querySelector(".mode-switch-pill__badge");
    expect(badge()).toBeNull();
    fireEvent.click(chatTab);
    expect(onChangeAppMode).toHaveBeenCalledWith("chat");
    rerender({ appMode: "chat" });
    expect(chatTab).toHaveAttribute("aria-selected", "true");
    expect(workTab).toHaveAttribute("aria-selected", "false");
    expect(getComputedStyle(badge()!).background).toContain("--elo-orange");
    expect(chatTab.querySelector(".mode-switch-pill__badge")).toBeNull();
    rerender({ appMode: "chat", workAttentionBadge: false });
    expect(badge()).toBeNull();
    rerender({ appMode: "chat", hosts: [], workAttentionBadge: true });
    expect(badge()).toBeInTheDocument();
    fireEvent.click(workTab);
    expect(onChangeAppMode).toHaveBeenLastCalledWith("work");
    rerender({ appMode: "work", workAttentionBadge: true });
    expect(badge()).toBeNull();
    expect(group()).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "日常聊天" })).toBeNull();
  });

  it("clears the Work badge in Chat when the last unread completion is acknowledged", () => {
    const { rerender } = renderHub({
      appMode: "chat", dailyChatSection, hosts: [{ ...host, sessions: [{ ...manual, runtimeState: "completed" }] }],
      unreadCompletedSessionIds: new Set([manual.id]),
    });
    const work = screen.getByRole("tab", { name: "Work" });
    expect(work.querySelector(".mode-switch-pill__badge")).toBeInTheDocument();
    rerender({ unreadCompletedSessionIds: new Set() });
    expect(work.querySelector(".mode-switch-pill__badge")).toBeNull();
    expect(screen.getByRole("tab", { name: "Chat", selected: true })).toBeInTheDocument();
  });

  it("tracks both history boundaries and lets explicit capabilities take precedence", () => {
    const navigation = Object.assign(new EventTarget(), { canGoBack: false, canGoForward: false });
    vi.stubGlobal("navigation", navigation);
    const { rerender } = renderHub();
    expect(button(/后退/)).toBeDisabled();
    expect(button(/前进/)).toBeDisabled();
    const navigate = (canGoBack: boolean, canGoForward: boolean) => act(() => {
      Object.assign(navigation, { canGoBack, canGoForward });
      navigation.dispatchEvent(new Event("currententrychange"));
    });
    navigate(true, false);
    expect(button(/后退/)).toBeEnabled();
    expect(button(/前进/)).toBeDisabled();
    navigate(false, true);
    expect(button(/后退/)).toBeDisabled();
    expect(button(/前进/)).toBeEnabled();
    rerender({ canGoBack: true, canGoForward: false });
    expect(button(/后退/)).toBeEnabled();
    expect(button(/前进/)).toBeDisabled();
  });

  it("omits conversation search and automation shortcuts from the primary sidebar while keeping global search", () => {
    const onSearch = vi.fn(), onOpenSearch = vi.fn(), onOpenAutomation = vi.fn();
    renderHub({ onSearch, onOpenSearch, onOpenAutomation, searchActive: true });
    expect(screen.queryByRole("button", { name: "对话搜索" })).toBeNull();
    expect(screen.queryByRole("button", { name: "自动化" })).toBeNull();
    fireEvent.click(button(/搜索/));
    expect(onSearch).toHaveBeenCalledOnce();
    expect(onOpenSearch).not.toHaveBeenCalled();
    expect(onOpenAutomation).not.toHaveBeenCalled();
  });

  it("routes history and collapse controls and hides collapse with the sidebar", () => {
    const onHistoryBack = vi.fn(), onHistoryForward = vi.fn(), onCollapseSidebar = vi.fn();
    const { rerender } = renderHub({ onHistoryBack, onHistoryForward, onCollapseSidebar, canGoBack: true, canGoForward: false });
    fireEvent.click(button(/后退/));
    expect(onHistoryBack).toHaveBeenCalledOnce();
    expect(button(/前进/)).toBeDisabled();
    rerender({ canGoBack: false, canGoForward: true });
    expect(button(/后退/)).toBeDisabled();
    fireEvent.click(button(/前进/));
    fireEvent.click(button("隐藏侧栏"));
    expect(onHistoryForward).toHaveBeenCalledOnce();
    expect(onCollapseSidebar).toHaveBeenCalledOnce();
    rerender({ sidebarVisible: false });
    expect(screen.queryByRole("button", { name: "隐藏侧栏" })).toBeNull();
  });

  it("keeps the update banner above the footer across modes and download states", () => {
    const onOpen = vi.fn();
    const updateBanner = { version: "1.2.3", onOpen };
    const { rerender } = renderHub({ updateBanner, footer: <footer>Account</footer> });
    const footer = screen.getByText("Account");
    const banner = button(/新版本 v1\.2\.3.*重启更新/);
    expect(banner.nextElementSibling).toBe(footer);
    fireEvent.click(banner);
    expect(onOpen).toHaveBeenCalledOnce();
    rerender({ updateBanner: { ...updateBanner, downloading: true, percent: 64.7 } });
    expect(button(/正在下载 v1\.2\.3.*65%/)).toBeInTheDocument();
    rerender({ appMode: "chat", updateBanner: { ...updateBanner, paused: true } });
    expect(button(/下载已暂停 v1\.2\.3.*继续下载/).nextElementSibling).toBe(footer);
    rerender({ appMode: "chat", updateBanner: undefined });
    expect(screen.queryByRole("button", { name: /1\.2\.3/ })).toBeNull();
    expect(footer).toBeInTheDocument();
  });
});

describe("SessionHub workspace quick create", () => {
  it("opens a four-action menu in the body and calls the chosen handler once", () => {
    const onAddLocalFolder = vi.fn(async () => undefined), onNewSession = vi.fn(), onAddHost = vi.fn(), onOpenSettings = vi.fn();
    renderHub({ onAddLocalFolder, onNewSession, onAddHost, onOpenSettings });
    const add = button("添加项目或任务");
    expect(add).toHaveAttribute("aria-haspopup", "menu");
    expect(add).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(add);
    const menu = screen.getByRole("menu", { name: "添加项目或任务" });
    expect(menu).toHaveClass("workspace-add-menu");
    expect(menu.parentElement).toBe(document.body);
    expect(add).toHaveAttribute("aria-controls", menu.id);
    expect(add).toHaveAttribute("aria-expanded", "true");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "打开 / 添加本地文件夹…", "新建任务", "新建侧栏分组", "添加新主机…",
    ]);
    expect(within(menu).getByRole("separator").nextElementSibling).toBe(menuItem("添加新主机…"));
    expect(menuItem("打开 / 添加本地文件夹…")).toHaveFocus();
    fireEvent.click(menuItem("打开 / 添加本地文件夹…"));
    expect(onAddLocalFolder).toHaveBeenCalledExactlyOnceWith();
    expect(menu).not.toBeInTheDocument();
    expect(add).toHaveFocus();
    fireEvent.click(add);
    fireEvent.click(menuItem("新建任务"));
    expect(onNewSession).toHaveBeenCalledExactlyOnceWith();
    expect(add).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(add);
    fireEvent.click(menuItem("添加新主机…"));
    expect(onAddHost).toHaveBeenCalledExactlyOnceWith();
    expect(onOpenSettings).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("falls back to a new session and host settings when the optional handlers are absent", () => {
    const onNewSession = vi.fn(), onOpenSettings = vi.fn();
    renderHub({ language: "en", onNewSession, onOpenSettings });
    const add = button("Add project or task");
    fireEvent.click(add);
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Open / add local folder…", "New task", "New folder group", "Add host…",
    ]);
    fireEvent.click(menuItem("Open / add local folder…"));
    expect(onNewSession).toHaveBeenCalledExactlyOnceWith();
    fireEvent.click(add);
    fireEvent.click(menuItem("Add host…"));
    expect(onOpenSettings).toHaveBeenCalledExactlyOnceWith("hosts");
  });

  it("follows the add button on scroll and keeps the menu inside the viewport on resize", () => {
    renderHub();
    const add = button("添加项目或任务");
    const anchor = vi.spyOn(add, "getBoundingClientRect").mockReturnValue(new DOMRect(240, 100, 26, 26));
    fireEvent.click(add);
    const menu = screen.getByRole("menu");
    expect(menu.style.top).toBe("132px");
    Object.defineProperties(menu, { offsetWidth: { value: 214 }, offsetHeight: { value: 165 } });
    anchor.mockReturnValue(new DOMRect(240, 50, 26, 26));
    fireEvent.scroll(add.closest(".session-hub__list")!);
    expect(menu).toHaveStyle({ left: "52px", top: "82px" });
    vi.stubGlobal("innerWidth", 266);
    vi.stubGlobal("innerHeight", 220);
    fireEvent.resize(window);
    expect(menu).toHaveStyle({ left: "44px", top: "47px" });
    anchor.mockRestore();
  });

  it("creates a uniquely named folder, opens rename and offers the saved name for filing", () => {
    const onProjectsChange = vi.fn();
    const saved = { id: "saved", name: "新文件夹", items: [] };
    renderHub({ projects: { directories: [], expanded: [], folders: [saved] }, onProjectsChange });
    fireEvent.click(button("添加项目或任务"));
    fireEvent.click(menuItem("新建侧栏分组"));
    expect(document.querySelector(".workspace-add-menu")).toBeNull();
    const name = screen.getByRole("textbox", { name: "文件夹名称" });
    expect(name).toHaveFocus();
    expect(name).toHaveValue("新文件夹 2");
    const folder = onProjectsChange.mock.calls[0][0].folders[1];
    expect(folder).toEqual({ id: expect.any(String), name: "新文件夹 2", items: [] });
    fireEvent.change(name, { target: { value: "Review" } });
    fireEvent.keyDown(name, { key: "Enter" });
    expect(onProjectsChange).toHaveBeenLastCalledWith(expect.objectContaining({
      folders: [saved, { ...folder, name: "Review" }],
    }));
    const section = screen.getByRole("region", { name: "Review" });
    expect(section.querySelector(".flat-project-row")).toBeNull();
    fireEvent.click(within(section).getByRole("button", { name: "文件夹操作 · Review" }));
    expect(menuItem("重命名")).toBeEnabled();
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(within(section).getByRole("button", { expanded: true }));
    fireEvent.click(contextMenu(row("1"), "会话操作").getByRole("menuitem", { name: "移到「Review」" }));
    expect(section).toContainElement(row("1"));
    expect(section.querySelector(".flat-folder__toggle")).toHaveAttribute("aria-expanded", "true");
    expect(document.querySelectorAll("[data-session-id='manual-1']")).toHaveLength(1);
    fireEvent.click(button("文件夹操作 · Review"));
    fireEvent.click(menuItem("删除文件夹"));
    expect(screen.queryByRole("region", { name: "Review" })).toBeNull();
    expect(titles()).toEqual(["1"]);
  });

  it("closes on Escape, outside pointerdown, window blur, a second click or sidebar collapse", () => {
    const { rerender } = renderHub();
    const add = button("添加项目或任务");
    contextMenu(toggle(), "目录操作");
    fireEvent.click(add);
    expect(screen.getByRole("menu")).toHaveClass("workspace-add-menu");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(add).toHaveFocus();
    fireEvent.click(add);
    fireEvent.pointerDown(menuItem("新建任务"));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(add);
    fireEvent.blur(window);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(add);
    fireEvent.pointerDown(add);
    fireEvent.click(add);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(add);
    rerender({ sidebarVisible: false });
    expect(screen.queryByRole("menu")).toBeNull();
    rerender({ sidebarVisible: true });
    expect(button("添加项目或任务")).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps the folder picker in the workspace menu when the project list is empty", () => {
    const onAddLocalFolder = vi.fn();
    renderHub({ hosts: [], onAddLocalFolder });
    const projects = within(screen.getByRole("region", { name: "项目" }));
    expect(projects.getByText("暂无项目")).toHaveTextContent(/^暂无项目$/);
    expect(projects.getByText(/上方「\+」添加工作区/)).toBeVisible();
    expect(projects.queryByRole("button")).toBeNull();
    fireEvent.click(button("添加项目或任务"));
    fireEvent.click(menuItem("打开 / 添加本地文件夹…"));
    expect(onAddLocalFolder).toHaveBeenCalledExactlyOnceWith();
  });
});

describe("SessionHub flat projects", () => {
  it("switches between workflow status, flat and project views without duplicating filed rows", () => {
    const onSelectSession = vi.fn();
    renderHub({
      hosts: [host, mac], chats: projectChats(), onSelectSession,
      projects: {
        directories: [], expanded: [], worktreeStatuses: { [projectKey("mac", "/Users/me/app")]: "todo" },
        folders: [{ id: "audit", name: "AuditGroup", items: ["chat:c"] }],
      },
    });
    fireEvent.click(button("侧栏视图设置"));
    const modes = within(screen.getByRole("group", { name: "分组依据" }));
    const choose = (name: string) => fireEvent.click(modes.getByRole("button", { name }));
    choose("状态");
    expect(document.querySelector(".flat-project-group__header, .flat-projects > .flat-folder__header")).toBeNull();
    expect(screen.getByText("Todo").parentElement?.parentElement).toContainElement(row("Local shell"));
    expect(screen.getByText("In progress").parentElement?.parentElement).toContainElement(row("1"));
    expect(screen.getByRole("region", { name: "AuditGroup" })).toContainElement(row(chat.title));
    choose("无分组");
    expect(document.querySelector(".flat-project-group__header, .sidebar-status-group__header, .flat-projects > .flat-folder__header")).toBeNull();
    expect(document.querySelectorAll(".flat-project-row")).toHaveLength(3);
    expect(row("1").parentElement).toBe(row("Local shell").parentElement);
    expect(row("1")).toHaveTextContent("app · host-b");
    fireEvent.click(row("1"));
    expect(onSelectSession).toHaveBeenCalledExactlyOnceWith(manual);
    choose("项目");
    expect(titles()).toEqual(["1"]);
    expect(screen.getByRole("region", { name: "AuditGroup" })).toContainElement(row(chat.title));
  });

  it("orders conversations by recency across hosts and projects when grouped by status or ungrouped with default recent sort", () => {
    const stale = { ...manual, id: "s-stale", displayName: "Stale remote", lastActivityAt: "2026-11-19T00:00:00Z", runtimeState: "idle" as const };
    const workingOld = { ...manual, id: "s-working", displayName: "Running now", lastActivityAt: "2026-11-18T00:00:00Z", runtimeState: "working" as const };
    const freshLocal = { ...mac.sessions[0], id: "s-fresh", displayName: "Just chatted", lastActivityAt: "2026-11-21T12:00:00Z", runtimeState: "idle" as const };
    renderHub({
      hosts: [
        { ...host, sessions: [stale, workingOld] },
        { ...mac, sessions: [freshLocal] },
      ],
      projects: { directories: [], expanded: [], sidebarViewSettings: { groupBy: "status" } },
    });
    const renderedTitles = () => [...document.querySelectorAll(".flat-project-row__title")].map((node) => node.textContent);
    expect(renderedTitles()).toEqual(["Running now", "Just chatted", "Stale remote"]);
    fireEvent.click(button("侧栏视图设置"));
    fireEvent.click(within(screen.getByRole("group", { name: "分组依据" })).getByRole("button", { name: "无分组" }));
    expect(renderedTitles()).toEqual(["Running now", "Just chatted", "Stale remote"]);
  });

  it("displays the final path segment and full tooltip under long SSH labels in either fold state", () => {
    const displayName = "production-".repeat(16);
    const cwd = "/prefix/shared/team/for-ui-overflow-check";
    renderHub({
      hosts: [{ ...host, host: { ...host.host, displayName }, sessions: [{ ...manual, cwd }] }],
      projects: { directories: [], expanded: [], sidebarViewSettings: { directoryPathDepth: 3 } },
    });
    const leaf = screen.getByText("for-ui-overflow-check");
    const repo = leaf.closest(".flat-project-group__repo")!;
    expect(repo).toHaveTextContent("shared/team/for-ui-overflow-check");
    expect(repo).toHaveAttribute("data-tooltip", cwd);
    const project = leaf.closest("button")!;
    expect(project).toHaveAttribute("aria-expanded", "true");
    expect(project.querySelector(".flat-project-group__host")).toBeNull();
    fireEvent.click(button("侧栏视图设置"));
    const showHostSwitch = screen.getByRole("switch", { name: "显示主机" });
    expect(showHostSwitch).not.toBeChecked();
    fireEvent.click(showHostSwitch);
    expect(showHostSwitch).toBeChecked();
    expect(project.querySelector(".flat-project-group__host")).toHaveAttribute("title", displayName);
    fireEvent.click(showHostSwitch);
    expect(project.querySelector(".flat-project-group__host")).toBeNull();
    fireEvent.click(project);
    expect(project).toHaveAttribute("aria-expanded", "false");
    expect(repo).toHaveAttribute("data-tooltip", cwd);
  });

  it("keeps same-name local and remote projects separate and selects the right session", () => {
    const onSelectSession = vi.fn(), onAcknowledgeSession = vi.fn(), onNewSession = vi.fn();
    const { rerender } = renderHub({ hosts: [mac, host], localUser: "me", onSelectSession, onAcknowledgeSession, onNewSession });
    const projects = screen.getByRole("region", { name: "项目" });
    expect(projects.querySelectorAll(".flat-projects > .flat-project-group")).toHaveLength(2);
    expect(group("app · local")).toContainElement(row("Local shell"));
    expect(group()).toContainElement(row("1"));
    expect(row("1")).toHaveAttribute("data-session-id", manual.id);
    expect(row("1").parentElement).toHaveClass("flat-project-group__items");
    expect(row("1").parentElement?.parentElement).toBe(group());
    fireEvent.click(row("1"));
    expect(onAcknowledgeSession).toHaveBeenCalledExactlyOnceWith(manual.id);
    expect(onSelectSession).toHaveBeenCalledExactlyOnceWith(manual);
    rerender({ selectedSessionId: manual.id });
    expect(row("1")).toHaveClass("flat-project-row--active");
    expect(row("1")).toHaveAttribute("aria-current", "true");
    expect(row("Local shell")).not.toHaveAttribute("aria-current");
    fireEvent.click(button("在这里新建会话 · app · local"));
    expect(onNewSession).toHaveBeenCalledExactlyOnceWith({ hostId: "mac", directory: "/Users/me/app" });
  });

  it("folds quiet projects below live sessions and reveals a selected quiet session", () => {
    const past: SessionRecord = { ...manual, id: "past", displayName: "Past run", cwd: "/srv/old", runtimeState: "completed" };
    const { rerender } = renderHub({
      hosts: [{ ...host, sessions: [past, manual] }],
      projects: { directories: [{ hostId: "host-1", path: "/srv/empty" }], expanded: [] },
    });
    const show = button(/展开其余 2 个静默项目/);
    expect(show).toHaveAttribute("aria-expanded", "false");
    expect(group().nextElementSibling).toBe(show);
    expect(screen.queryByText("Past run")).toBeNull();
    expect(screen.queryByText("empty")).toBeNull();
    fireEvent.click(show);
    expect(group("old ☁ host-b")).toContainElement(row("Past run"));
    expect(group("empty ☁ host-b")).toBeInTheDocument();
    expect(button(/收起静默项目/)).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(button(/收起静默项目/));
    expect(screen.queryByText("Past run")).toBeNull();
    rerender({ selectedSessionId: past.id });
    expect(row("Past run")).toHaveAttribute("aria-current", "true");
    expect(button(/展开其余 1 个静默项目/)).toBeInTheDocument();
  });

  it("expands a host with only silent projects from its own header", () => {
    renderHub({ hosts: [mac, { ...host, sessions: [{ ...manual, runtimeState: "completed" }] }] });
    const machine = button("host-b");
    expect(machine).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "app ☁ host-b" })).toBeNull();
    fireEvent.click(machine);
    expect(machine).toHaveAttribute("aria-expanded", "true");
    expect(group()).toContainElement(row("1"));
  });

  it("persists a collapse per host, then reopens the group for an external selection", () => {
    const onProjectsChange = vi.fn();
    const { rerender } = renderHub({ hosts: [mac, host], localUser: "me", onProjectsChange });
    fireEvent.click(toggle());
    expect(onProjectsChange).toHaveBeenCalledWith(expect.objectContaining({ collapsed: [projectKey("host-1", "/srv/app")] }));
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(titles()).toEqual([]);
    expect(titles("app · local")).toEqual(["Local shell"]);
    rerender({ selectedSessionId: manual.id });
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
    expect(row("1")).toHaveAttribute("aria-current", "true");
    rerender({ selectedSessionId: "local" });
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
  });

  it("lets a pending approval reveal a collapsed project without overwriting its saved state", () => {
    const projects = { directories: [], expanded: [], collapsed: [projectKey("host-1", "/srv/app")] };
    const onProjectsChange = vi.fn();
    const { rerender } = renderHub({ projects, onProjectsChange });
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    rerender({ hosts: [{ ...host, sessions: [waiting] }] });
    expect(group()).toContainElement(row("Deploy"));
    rerender({ hosts: [host] });
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(onProjectsChange).not.toHaveBeenCalled();
  });

  it("regroups an unplaced session under a pinned project when tmux finds its subdirectory", () => {
    const unplaced = { ...manual, id: "unplaced", remoteSessionId: "11", displayName: "11", cwd: undefined };
    const { rerender } = renderHub({
      hosts: [{ ...host, sessions: [manual, unplaced] }],
      projects: { directories: [{ hostId: "host-1", path: "/srv/app" }], expanded: [] },
    });
    expect(group()).not.toContainElement(row("11"));
    rerender({ foundDirectories: { unplaced: "/srv/app/src" } });
    expect(group()).toContainElement(row("11"));
    expect(document.querySelectorAll(".flat-project-group")).toHaveLength(1);
  });

  it("pins, unpins and cleans up the specific directory from its context menu", () => {
    const onProjectsChange = vi.fn(), onCleanupWorktrees = vi.fn(), onNewSession = vi.fn();
    renderHub({ onProjectsChange, onCleanupWorktrees, onNewSession });
    const menu = () => contextMenu(toggle(), "目录操作");
    const scope = { hostId: "host-1", directory: "/srv/app" };
    fireEvent.click(menu().getByRole("menuitem", { name: "固定在列表里" }));
    expect(onProjectsChange).toHaveBeenLastCalledWith(expect.objectContaining({ directories: [{ hostId: "host-1", path: "/srv/app" }] }));
    fireEvent.click(menu().getByRole("menuitem", { name: "取消固定" }));
    expect(onProjectsChange).toHaveBeenLastCalledWith(expect.objectContaining({ directories: [] }));
    fireEvent.click(menu().getByRole("menuitem", { name: "在这里新建会话" }));
    expect(onNewSession).toHaveBeenCalledWith(scope);
    fireEvent.click(menu().getByRole("menuitem", { name: "清理 worktree…" }));
    expect(onCleanupWorktrees).toHaveBeenCalledWith(scope);
  });

  it("renders linked checkouts inline and targets the empty worktree on click and right-click", () => {
    const repo = "/srv/app", path = "/worktrees/review";
    const flags = { bare: false, locked: false, prunable: false };
    const overview: WorktreeOverview = {
      hostId: "host-1", checkedAt: 1, directories: { [repo]: { repo, worktree: repo } },
      repos: [{ path: repo, worktrees: [
        { ...flags, path: repo, main: true, branch: "main", moshi: false },
        { ...flags, path, main: false, branch: "review", moshi: true },
      ] }],
    };
    const onNewSession = vi.fn(), onProjectsChange = vi.fn();
    renderHub({ worktreeState: { overviews: { "host-1": overview }, refresh: vi.fn(), receive: vi.fn() }, onNewSession, onProjectsChange });
    expect(titles()).toEqual(["1", "review"]);
    expect(row("1").querySelector(".flat-project-row__branch")).toHaveTextContent("main");
    expect(row("1").querySelector(".flat-project-row__branch svg")).toBeInTheDocument();
    const checkout = row("review");
    expect(checkout.parentElement).toBe(row("1").parentElement);
    expect(checkout).toHaveAttribute("data-worktree-key", worktreeKey("host-1", path));
    fireEvent.click(checkout);
    expect(onNewSession).toHaveBeenCalledExactlyOnceWith({ hostId: "host-1", directory: path, fromWorktree: true });
    const menu = contextMenu(checkout, "worktree 操作");
    fireEvent.click(menu.getByRole("menuitem", { name: "标记为未读" }));
    expect(onProjectsChange).toHaveBeenCalledWith(expect.objectContaining({ unreadWorktrees: [worktreeKey("host-1", path)] }));
    expect(within(row("review")).getByRole("img", { name: "未读" })).toHaveClass("elo-status-dot--unread");
    expect(within(row("1")).queryByRole("img")).toBeNull();
  });

  it("highlights the parent of a focused pane unless a task points to another session", () => {
    const pane = { ...manual, id: "pane", displayName: "Split pane" };
    const related = { ...manual, id: "linked", displayName: "Task" };
    const { rerender } = renderHub({
      hosts: [{ ...host, sessions: [manual, pane, related] }], paneParents: { pane: manual.id }, focusedPaneId: pane.id,
    });
    expect(titles()).toEqual(["1", "Task"]);
    expect(row("1")).toHaveAttribute("aria-current", "true");
    rerender({ relatedSessionId: related.id });
    expect(row("1")).not.toHaveAttribute("aria-current");
    expect(row("Task")).toHaveClass("flat-project-row--active");
  });

  it("drags only terminal sessions to panes while letting chats drag onto the workspace board", () => {
    renderHub({ chats: projectChats() });
    const transfer = { setData: vi.fn(), effectAllowed: "" };
    const ended = vi.fn();
    const stop = onSessionDragEnd(ended);
    try {
      expect(row(chat.title)).toHaveAttribute("draggable", "true");
      expect(row("1")).toHaveAttribute("draggable", "true");
      fireEvent.dragStart(row(chat.title), { dataTransfer: transfer });
      expect(transfer.setData).not.toHaveBeenCalledWith(SESSION_DRAG_TYPE, expect.anything());
      fireEvent.dragEnd(row(chat.title));
      transfer.setData.mockClear();
      fireEvent.dragStart(row("1"), { dataTransfer: transfer });
      expect(transfer.setData).toHaveBeenCalledWith(SESSION_DRAG_TYPE, manual.id);
      expect(ended).not.toHaveBeenCalled();
      fireEvent.dragEnd(row("1"));
      expect(ended).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });

  it("opens a linked task or deletes a session from its row menu without selecting it", () => {
    const onDeleteSession = vi.fn(), onOpenTask = vi.fn(), onSelectSession = vi.fn();
    const task = {
      id: "task-1", title: "后台刷新 Iceberg 元数据", stage: "develop", priority: "medium" as const, checklist: [],
      sessionId: manual.id, createdAt: "2026-09-11T00:00:00.000Z", updatedAt: "2026-09-11T00:00:00.000Z",
    };
    renderHub({ onDeleteSession, onOpenTask, onSelectSession, tasks: [task] });
    const menu = () => contextMenu(row("1"), "会话操作");
    fireEvent.click(menu().getByRole("menuitem", { name: "在任务看板中打开: 后台刷新 Iceberg 元数据" }));
    expect(onOpenTask).toHaveBeenCalledWith(task);
    const remove = menu().getByRole("menuitem", { name: "删除会话" });
    expect(remove).toHaveClass("sidebar-menu__danger");
    fireEvent.click(remove);
    expect(onDeleteSession).toHaveBeenCalledWith(manual);
    expect(onSelectSession).not.toHaveBeenCalled();
  });
});

describe("SessionHub structured chats", () => {
  it("selects a waiting chat alongside its terminal and keeps the active row distinct", () => {
    const question: StructuredChatSummary = { ...chat, status: "waiting" };
    const chats = projectChats([question]);
    const { rerender } = renderHub({ chats });
    expect(titles()).toEqual([chat.title, "1"]);
    const conversation = row(chat.title);
    expect(conversation).toHaveAttribute("data-chat-id", chat.id);
    expect(within(conversation).getByRole("img", { name: "等待处理" })).toHaveClass("elo-status-dot--waiting");
    fireEvent.click(conversation);
    expect(chats.onSelect).toHaveBeenCalledExactlyOnceWith(question);
    rerender({ chats: { ...chats, activeId: chat.id } });
    expect(conversation).toHaveClass("flat-project-row--active");
    expect(conversation).toHaveAttribute("aria-current", "true");
    expect(row("1")).not.toHaveAttribute("aria-current");
  });

  it.each([
    ["结束", "onEnd"],
    ["删除", "onDelete"],
    ["在终端里继续", "onContinueInTerminal"],
    ["侧聊", "onForkSideChat"],
    ["分享", "onShare"],
  ] as const)("routes %s to the right-clicked chat without selecting it", (label, action) => {
    const target = { ...chat, id: "other", title: "Check logs", agentSessionId: "thread-2" };
    const chats = {
      ...projectChats([chat, target]), activeId: chat.id, onContinueInTerminal: vi.fn(), onForkSideChat: vi.fn(), onShare: vi.fn(),
    };
    renderHub({ chats });
    const menu = contextMenu(row(target.title), "聊天操作");
    fireEvent.click(menu.getByRole("menuitem", { name: label }));
    expect(chats[action]).toHaveBeenCalledExactlyOnceWith(target);
    expect(chats.onSelect).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("allows handoff without a resume id for a running or previously used ACP chat", () => {
    const running: StructuredChatSummary = { ...chat, agent: "antigravity" };
    const stopped: StructuredChatSummary = {
      ...chat, id: "used", title: "Previous chat", agent: "gemini", status: "stopped", updatedAt: "2026-11-21T00:00:00Z",
    };
    const onContinueInTerminal = vi.fn();
    renderHub({ chats: { ...projectChats([running, stopped]), onContinueInTerminal } });
    for (const target of [running, stopped]) {
      const menu = contextMenu(row(target.title), "聊天操作");
      fireEvent.click(menu.getByRole("menuitem", { name: "在终端里继续" }));
      expect(onContinueInTerminal).toHaveBeenLastCalledWith(target);
    }
  });

  it("can delete a never-started chat without offering to end or resume it", () => {
    const stopped: StructuredChatSummary = { ...chat, status: "stopped" };
    const chats = { ...projectChats([stopped]), onContinueInTerminal: vi.fn() };
    renderHub({ chats });
    const menu = contextMenu(row(chat.title), "聊天操作");
    expect(menu.queryByRole("menuitem", { name: "结束" })).toBeNull();
    expect(menu.queryByRole("menuitem", { name: "在终端里继续" })).toBeNull();
    fireEvent.click(menu.getByRole("menuitem", { name: "删除" }));
    expect(chats.onDelete).toHaveBeenCalledWith(stopped);
  });
});

describe("SessionHub session status", () => {
  it("marks a chat that finished out of sight unread and dates it by its end", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2027-01-01T04:48:10.000Z") });
    try {
      const endedAt = "2027-01-01T04:44:28.000Z";
      const base = projectChats().list[0];
      const working: StructuredChatSummary = { ...base, id: "long", title: "Long run", status: "working", updatedAt: "2027-01-01T03:28:22.000Z", lastTurn: undefined };
      const done: StructuredChatSummary = { ...working, status: "idle", updatedAt: endedAt, lastTurn: { status: "done", endedAt } };
      const { rerender } = renderHub({ chats: projectChats([working]) });
      expect(within(row("Long run")).getByRole("img", { name: "工作中" })).toHaveClass("elo-status-dot--working");
      rerender({ chats: projectChats([done]) });
      expect(within(row("Long run")).getByRole("img", { name: "未读" })).toHaveClass("elo-status-dot--unread");
      expect(row("Long run").querySelector(".flat-project-row__time")).toHaveTextContent("3m");
      act(() => acknowledgeVisibleChat(done));
      expect(within(row("Long run")).queryByRole("img")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks a green unread completion as read from the menu without opening the terminal", () => {
    render(<style>{statusStyles}</style>);
    const completed: SessionRecord = { ...manual, runtimeState: "completed" };
    const onAcknowledgeSession = vi.fn(), onSelectSession = vi.fn();
    const { rerender } = renderHub({
      hosts: [{ ...host, sessions: [completed] }], unreadCompletedSessionIds: new Set([completed.id]),
      onAcknowledgeSession, onSelectSession,
    });
    const dot = within(row("1")).getByRole("img", { name: "未读" });
    expect(dot).toHaveClass("elo-status-dot--unread");
    expect(getComputedStyle(dot).background).toBe("var(--elo-accent)");
    const menu = contextMenu(row("1"), "会话操作");
    fireEvent.click(menu.getByRole("menuitem", { name: "标记完成通知为已读" }));
    expect(onAcknowledgeSession).toHaveBeenCalledExactlyOnceWith(completed.id);
    expect(onSelectSession).not.toHaveBeenCalled();
    rerender({ unreadCompletedSessionIds: new Set() });
    expect(within(row("1")).queryByRole("img")).toBeNull();
    expect(contextMenu(row("1"), "会话操作").queryByRole("menuitem", { name: "标记完成通知为已读" })).toBeNull();
  });

  it("shows a single pulsing blue working dot or orange waiting dot ahead of stale unread state", () => {
    render(<style>{statusStyles}</style>);
    const working: SessionRecord = { ...manual, id: "build", displayName: "Build", runtimeState: "working" };
    renderHub({ hosts: [{ ...host, sessions: [working, waiting] }], unreadCompletedSessionIds: new Set([working.id, waiting.id]) });
    const blue = within(row("Build")).getByRole("img");
    expect(blue).toHaveAccessibleName("工作中");
    expect(blue).toHaveClass("elo-status-dot--working");
    expect(getComputedStyle(blue).background).toBe("var(--elo-blue)");
    expect(getComputedStyle(blue).animation).toContain("elo-dot-pulse");
    const orange = within(row("Deploy")).getByRole("img");
    expect(orange).toHaveAccessibleName("等待处理");
    expect(orange).toHaveClass("elo-status-dot--waiting");
    expect(getComputedStyle(orange).background).toBe("var(--elo-orange)");
  });

  it.each([
    ["working", undefined, "工作中"],
    ["waiting", "permission", "等批准"],
    ["waiting", "question", "等回答"],
    ["waiting", undefined, "等待输入"],
  ] as const)("keeps the live %s/%s label ahead of unread completion", (runtimeState, attentionType, label) => {
    expect(runtimeLabel({ ...manual, agentType: "claude", runtimeState, attentionType }, "zh-CN", true, true)).toBe(label);
  });

  it.each([
    ["zh-CN", "opencode", "状态未知"],
    ["en", "kiro", "Status unknown"],
  ] as const)("suppresses guessed waiting and unread dots for %s hookless agent %s", (language, agentType, label) => {
    const session = { ...waiting, agentType };
    renderHub({ language, hosts: [{ ...host, sessions: [session] }], unreadCompletedSessionIds: new Set([session.id]) });
    expect(runtimeLabel(session, language, true, true)).toBe(label);
    expect(within(row("Deploy")).queryByRole("img")).toBeNull();
  });

  it.each([
    ["zh-CN", "等回答", "等待处理"],
    ["en", "Question", "Waiting"],
  ] as const)("honors an explicitly reported hookless question in %s", (language, label, dot) => {
    const session: SessionRecord = {
      ...waiting, agentType: "pi", attentionType: "question", turnStateSource: "program-status",
      programStatus: { state: "blocked", kind: "question", active: true, seq: 2, observedAt: 1000, stateSince: 1000, app: "pi" },
    };
    renderHub({ language, hosts: [{ ...host, sessions: [session] }] });
    expect(runtimeLabel(session, language, true)).toBe(label);
    expect(within(row("Deploy")).getByRole("img", { name: dot })).toHaveClass("elo-status-dot--waiting");
  });
});

describe("SessionHub inbox", () => {
  it("counts a waiting session, opens it in place and returns to projects on Close or Escape", async () => {
    const onSelectSession = vi.fn(), onAcknowledgeSession = vi.fn(), onAttentionCount = vi.fn();
    renderHub({ hosts: [{ ...host, sessions: [waiting] }], onSelectSession, onAcknowledgeSession, onAttentionCount });
    const inbox = () => button("查看收件箱（1）");
    expect(onAttentionCount).toHaveBeenLastCalledWith(1);
    expect(inbox().querySelector(".sidebar-bell-count")).toHaveTextContent("1");
    fireEvent.click(inbox());
    const panel = screen.getByRole("region", { name: "收件箱" });
    expect(document.querySelector(".sidebar-brand-row")).toBeNull();
    expect(screen.queryByRole("region", { name: "项目" })).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: /^Deploy ·/ }));
    expect(onSelectSession).toHaveBeenCalledExactlyOnceWith(waiting);
    expect(onAcknowledgeSession).toHaveBeenCalledWith(waiting.id);
    expect(panel).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: /关闭收件箱/ }));
    expect(panel).not.toBeInTheDocument();
    expect(button("新建任务").previousElementSibling).toHaveClass("sidebar-brand-row");
    expect(group()).toContainElement(row("Deploy"));
    await waitFor(() => expect(inbox()).toHaveFocus());
    fireEvent.click(inbox());
    fireEvent.keyDown(button(/关闭收件箱/), { key: "Escape" });
    expect(screen.queryByRole("region", { name: "收件箱" })).toBeNull();
    expect(group()).toBeInTheDocument();
  });

  it("routes a daily approval to daily chat without adding its conversation to Work projects", () => {
    const onOpenDailyChat = vi.fn();
    const chats = projectChats();
    const { rerender } = renderHub({
      chats, dailyChatSection, onOpenDailyChat,
      dailyChatNeeds: [{ id: "daily-only", title: "读书笔记", driver: "codex", updatedAt: "2026-12-01T00:00:00Z" }],
    });
    expect(screen.queryByText("读书笔记")).toBeNull();
    fireEvent.click(button("查看收件箱（1）"));
    fireEvent.click(button(/^读书笔记 ·/));
    expect(onOpenDailyChat).toHaveBeenCalledWith("daily-only");
    expect(chats.onSelect).not.toHaveBeenCalled();
    rerender({ appMode: "chat" });
    expect(screen.queryByRole("region", { name: "收件箱" })).toBeNull();
    expect(screen.getByRole("region", { name: "日常聊天" })).toBeInTheDocument();
    rerender({ appMode: "work" });
    expect(group()).toBeInTheDocument();
  });
});

describe("SessionHub view settings", () => {
  it("filters matching repositories by host, then resets the view and active indicator", () => {
    const onProjectsChange = vi.fn();
    renderHub({ localUser: "me", hosts: [host, mac], onProjectsChange });
    const trigger = button("侧栏视图设置");
    const dot = () => trigger.querySelector(".sidebar-view-trigger__dot");
    expect(dot()).toBeNull();
    expect(row("Local shell")).toBeInTheDocument();
    fireEvent.click(trigger);
    const settings = within(screen.getByRole("dialog", { name: "侧栏视图设置" }));
    fireEvent.click(settings.getByText("主机", { selector: "summary" }));
    fireEvent.click(settings.getByRole("checkbox", { name: "host-b" }));
    expect(onProjectsChange).toHaveBeenLastCalledWith(expect.objectContaining({ sidebarViewSettings: { hostIds: ["host-1"] } }));
    expect(dot()).toBeInTheDocument();
    expect(screen.getByText("工作区 · host-b")).toBeInTheDocument();
    expect(screen.queryByText("Local shell")).toBeNull();
    expect(titles()).toEqual(["1"]);
    fireEvent.click(settings.getByRole("button", { name: "重置筛选" }));
    expect(onProjectsChange).toHaveBeenLastCalledWith({ directories: [], expanded: [] });
    expect(dot()).toBeNull();
    expect(group("app · local")).toContainElement(row("Local shell"));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("hides inactive projects by age but retains a waiting project of the same age", () => {
    const lastActivityAt = new Date(Date.now() - 5 * 86_400_000).toISOString();
    const quiet = { ...manual, lastActivityAt };
    const pending = { ...waiting, lastActivityAt, cwd: "/srv/ops" };
    renderHub({ hosts: [{ ...host, sessions: [quiet, pending] }] });
    expect(group()).toBeInTheDocument();
    fireEvent.click(button("侧栏视图设置"));
    const days = within(screen.getByRole("group", { name: "隐藏不活跃项" }));
    fireEvent.click(days.getByRole("button", { name: "3天" }));
    expect(screen.queryByRole("button", { name: "app ☁ host-b" })).toBeNull();
    expect(group("ops ☁ host-b")).toContainElement(row("Deploy"));
    fireEvent.click(days.getByRole("button", { name: "7天" }));
    expect(group()).toContainElement(row("1"));
    expect(group("ops ☁ host-b")).toContainElement(row("Deploy"));
  });

  it("removes anchored menus and settings on collapse and keeps them closed when reopened", () => {
    const { rerender } = renderHub();
    contextMenu(toggle(), "目录操作");
    fireEvent.click(button("侧栏视图设置"));
    expect(screen.getByRole("dialog", { name: "侧栏视图设置" })).toBeInTheDocument();
    rerender({ sidebarVisible: false });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    rerender({ sidebarVisible: true });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(button("侧栏视图设置")).toHaveAttribute("aria-expanded", "false");
  });
});

describe("SessionHub ordering and filing", () => {
  const second = { ...manual, id: "s2", remoteSessionId: "second", displayName: "second", tmuxPane: "second" };
  const other = { ...manual, id: "s3", remoteSessionId: "third", displayName: "third", tmuxPane: "third", cwd: "/srv/other" };

  it("uses live status to break ties when the default recent sort was omitted", () => {
    const store = new SessionRuntimeStore();
    const first = { ...manual, displayName: "First", createdAt: "2026-11-19T00:00:00Z" };
    const second = { ...first, id: "second", remoteSessionId: "2", displayName: "Second" };
    render(<SessionRuntimeContext.Provider value={store}>
      <Harness hosts={[{ ...host, sessions: [first, second] }]} />
    </SessionRuntimeContext.Provider>);
    expect(titles()).toEqual(["First", "Second"]);
    act(() => store.setState(second.id, "working"));
    expect(titles()).toEqual(["Second", "First"]);
    contextMenu(row("Second"), "会话操作");
    expect(titles()).toEqual(["Second", "First"]);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(titles()).toEqual(["Second", "First"]);
  });

  it("places newly created and most recently active conversations at the top by default and switches to manual on move", () => {
    const onProjectsChange = vi.fn();
    const older = { ...manual, id: "s-old", remoteSessionId: "old", displayName: "Older session", createdAt: "2026-11-19T00:00:00Z" };
    const newest = { ...manual, id: "s-new", remoteSessionId: "new", displayName: "今天天气如何", createdAt: "2026-11-21T00:00:00Z", runtimeState: "working" as const };
    renderHub({
      hosts: [{ ...host, sessions: [older, newest] }],
      chats: projectChats(),
      onProjectsChange,
    });
    // Default recency order: newest terminal (Nov 21) -> chat (Nov 20) -> older terminal (Nov 19).
    expect(titles()).toEqual(["今天天气如何", chat.title, "Older session"]);
    const topMenu = contextMenu(row("今天天气如何"), "会话操作");
    expect(topMenu.getByRole("menuitem", { name: "上移" })).toBeDisabled();
    fireEvent.click(topMenu.getByRole("menuitem", { name: "下移" }));
    expect(titles()).toEqual([chat.title, "今天天气如何", "Older session"]);
    expect(onProjectsChange).toHaveBeenLastCalledWith(expect.objectContaining({
      sidebarViewSettings: { sortBy: "manual" },
      sessionOrders: { [projectKey("host-1", "/srv/app")]: ["chat:c", "session:s-new", "session:s-old"] },
    }));
  });

  it("persists mixed terminal and chat order within their project and synchronizes terminal moves", () => {
    const onMoveSession = vi.fn(), onProjectsChange = vi.fn();
    const { rerender } = renderHub({
      hosts: [{ ...host, sessions: [manual, other, second] }],
      chats: projectChats(),
      projects: { directories: [], expanded: [], sidebarViewSettings: { sortBy: "manual" } },
      onMoveSession,
      onProjectsChange,
    });
    const firstMenu = contextMenu(row("1"), "会话操作");
    expect(firstMenu.getByRole("menuitem", { name: "上移" })).toBeDisabled();
    fireEvent.click(firstMenu.getByRole("menuitem", { name: "下移" }));
    expect(onMoveSession).toHaveBeenCalledExactlyOnceWith(manual.id, undefined);
    expect(titles()).toEqual(["second", "1", chat.title]);
    const chatMenu = contextMenu(row(chat.title), "聊天操作");
    expect(chatMenu.getByRole("menuitem", { name: "下移" })).toBeDisabled();
    fireEvent.click(chatMenu.getByRole("menuitem", { name: "上移" }));
    expect(titles()).toEqual(["second", chat.title, "1"]);
    expect(onMoveSession).toHaveBeenCalledOnce();
    expect(onProjectsChange).toHaveBeenLastCalledWith(expect.objectContaining({
      directoryOrders: { "host-1": ["/srv/app", "/srv/other"] },
      sessionOrders: { [projectKey("host-1", "/srv/app")]: ["session:s2", "chat:c", "session:manual-1"] },
    }));
    rerender({ hosts: [{ ...host, sessions: [other, second, manual] }] });
    expect(titles()).toEqual(["second", chat.title, "1"]);
    expect(titles("other ☁ host-b")).toEqual(["third"]);
  });

  it("reorders project headers within one host and respects the first and last boundaries", () => {
    renderHub({ hosts: [{ ...host, sessions: [manual, other] }, mac], localUser: "me" });
    const labels = () => [...document.querySelectorAll(".flat-project-group__repo")].map((node) => node.textContent);
    const menu = () => contextMenu(toggle("other ☁ host-b"), "目录操作");
    expect(menu().getByRole("menuitem", { name: "下移" })).toBeDisabled();
    fireEvent.click(menuItem("上移"));
    expect(labels()).toEqual(["other", "app", "app"]);
    expect(menu().getByRole("menuitem", { name: "上移" })).toBeDisabled();
    fireEvent.click(menuItem("下移"));
    expect(labels()).toEqual(["app", "other", "app"]);
  });

  it("moves sessions and chats out of their project and keeps folder actions available", () => {
    const onProjectsChange = vi.fn(), onNewSession = vi.fn();
    const saved = { id: "saved", name: "Saved", items: [manual.id] };
    renderHub({
      projects: { directories: [], expanded: [], folders: [saved] }, chats: projectChats(), onProjectsChange, onNewSession,
    });
    const filed = screen.getByRole("region", { name: "Saved" });
    const count = () => filed.querySelector(".flat-folder__count");
    expect(count()).toHaveTextContent(/^1$/);
    expect(filed).toContainElement(row("1"));
    expect(titles()).toEqual([chat.title]);
    fireEvent.click(contextMenu(row(chat.title), "聊天操作").getByRole("menuitem", { name: "移到「Saved」" }));
    expect(onProjectsChange).toHaveBeenLastCalledWith(expect.objectContaining({ folders: [{ ...saved, items: [manual.id, "chat:c"] }] }));
    expect(filed).toContainElement(row(chat.title));
    expect(count()).toHaveTextContent(/^2$/);
    expect(document.querySelector(".flat-project-group")).toBeNull();
    fireEvent.click(contextMenu(row("1"), "会话操作").getByRole("menuitem", { name: /文件夹操作 · Saved/ }));
    fireEvent.click(menuItem("在这里新建会话"));
    expect(onNewSession).toHaveBeenCalledWith({ folderId: saved.id });
    fireEvent.click(contextMenu(row(chat.title), "聊天操作").getByRole("menuitem", { name: "移回「host-b」" }));
    expect(onProjectsChange).toHaveBeenLastCalledWith(expect.objectContaining({ folders: [saved] }));
    expect(titles()).toEqual([chat.title]);
    expect(filed).not.toContainElement(row(chat.title));
    expect(count()).toHaveTextContent(/^1$/);
  });
});

describe("SessionHub host menus", () => {
  it("keeps host menus, drag reorder and manual reveal on headers without status or counts", () => {
    const onMoveHost = vi.fn(), onSyncHost = vi.fn();
    renderHub({ hosts: [host, mac], onMoveHost, onSyncHost, selectedSessionId: manual.id, revealSessions: false });
    const machine = button("host-b");
    const first = machine.closest<HTMLElement>(".flat-folder__header")!;
    const second = button("Laptop").closest<HTMLElement>(".flat-folder__header")!;
    for (const header of [first, second]) {
      expect(header.querySelector(".flat-folder__state, .flat-folder__count")).toBeNull();
    }
    expect(row("1")).toHaveAccessibleDescription("可连接");
    expect(contextMenu(machine, "文件夹操作").getByRole("menuitem", { name: "同步" })).toBeEnabled();
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(button("主机操作 · host-b"));
    fireEvent.click(menuItem("同步"));
    expect(onSyncHost).toHaveBeenCalledExactlyOnceWith(host.host.id);
    const dataTransfer = { setData: vi.fn() };
    fireEvent.dragStart(first.querySelector(".flat-folder__grip")!, { dataTransfer });
    fireEvent.dragOver(second, { dataTransfer });
    fireEvent.drop(second, { dataTransfer });
    expect(onMoveHost).toHaveBeenCalledExactlyOnceWith(host.host.id, undefined);
    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(machine);
    expect(screen.queryByRole("button", { name: "app ☁ host-b" })).toBeNull();
    expect(machine).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button("在侧栏定位当前会话"));
    expect(machine).toHaveAttribute("aria-expanded", "true");
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
    expect(row("1")).toHaveAttribute("aria-current", "true");
  });

  it("offers host-level creation and sync, or connect for a manually disconnected destination", () => {
    const onSyncHost = vi.fn(), onConnectHost = vi.fn(), onNewSession = vi.fn();
    const { rerender } = renderHub({ onSyncHost, onConnectHost, onNewSession });
    fireEvent.click(openHostMenu().getByRole("menuitem", { name: "在这里新建会话" }));
    expect(onNewSession).toHaveBeenCalledWith({ hostId: "host-1" });
    fireEvent.click(openHostMenu().getByRole("menuitem", { name: "同步" }));
    expect(onSyncHost).toHaveBeenCalledWith("host-1");
    const disconnected = { ...host.host, autoConnect: false };
    rerender({ hosts: [{ ...host, host: disconnected, runtimeState: "disconnected" }] });
    const menu = openHostMenu();
    expect(menu.queryByRole("menuitem", { name: "同步" })).toBeNull();
    fireEvent.click(menu.getByRole("menuitem", { name: "连接" }));
    expect(onConnectHost).toHaveBeenCalledWith(disconnected);
  });

  it("reorders hosts from the related machine menu in English", () => {
    const onMoveHost = vi.fn();
    renderHub({ hosts: [host, mac], localUser: "me", language: "en", onMoveHost });
    fireEvent.click(contextMenu(toggle("app · local"), "Directory actions").getByRole("menuitem", { name: /Folder actions · Laptop/ }));
    expect(menuItem("Move Down")).toBeDisabled();
    fireEvent.click(menuItem("Move Up"));
    expect(onMoveHost).toHaveBeenCalledWith("mac", "host-1");
  });

  it("lists unattached sessions on demand in the host menu and attaches the chosen one", async () => {
    const listHostSessions = vi.fn(async () => [
      { name: "1", windows: 1, attachedClients: 1 },
      { name: "moshihub", windows: 2, attachedClients: 0 },
    ]);
    const onAttachSession = vi.fn(async () => undefined);
    renderHub({ listHostSessions, onAttachSession });
    expect(listHostSessions).not.toHaveBeenCalled();
    const machine = openHostMenu();
    expect(listHostSessions).toHaveBeenCalledWith("host-1");
    const waiting = await machine.findByRole("group", { name: "还没接入的 tmux · 1" });
    expect(waiting).toHaveTextContent("moshihubtmux · 2 个窗口接入");
    await act(async () => { fireEvent.click(within(waiting).getByRole("button", { name: "接入 moshihub" })); });
    expect(onAttachSession).toHaveBeenCalledWith(host.host, expect.objectContaining({ name: "moshihub" }));
  });

  it("hides unattached sessions from the previous SSH destination before the replacement list arrives", async () => {
    const listHostSessions = vi.fn()
      .mockResolvedValueOnce([{ name: "old-target", windows: 1, attachedClients: 0 }])
      .mockResolvedValueOnce([{ name: "new-target", windows: 1, attachedClients: 0 }]);
    const props = { listHostSessions, onAttachSession: vi.fn(async () => undefined) };
    const { rerender } = renderHub(props);
    openHostMenu();
    await screen.findByRole("button", { name: "接入 old-target" });
    rerender({ hosts: [{ ...host, host: { ...host.host, sshPort: 2222 } }] });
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
      hosts: [{ ...host, sessions: [legacy] }],
      listHostSessions: vi.fn(async () => [first, second]), onAttachSession,
    });
    openHostMenu();
    const attach = await screen.findByRole("button", { name: "接入 same · 000002" });
    expect(screen.queryByRole("button", { name: "接入 same · 000001" })).toBeNull();
    await act(async () => { fireEvent.click(attach); });
    expect(onAttachSession).toHaveBeenCalledWith(host.host, second);
  });

  it("shows the first few sessions not in the Hub, and the rest on request", async () => {
    const listHostSessions = vi.fn(async () => Array.from({ length: 12 }, (_, index) => ({ name: `t${index}`, windows: 1, attachedClients: 0 })));
    renderHub({ listHostSessions, onAttachSession: vi.fn() });
    openHostMenu();
    const waiting = await screen.findByRole("group", { name: "还没接入的 tmux · 12" });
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
    const view = renderHub({ listHostSessions, onAttachSession: vi.fn(), hosts: [hostWithDaemon] });
    openHostMenu();
    await screen.findByRole("button", { name: "接入 already-unattached" });

    view.rerender({ hosts: [{ ...host, sessions: [] }] });
    // Even while the background refresh is still pending, the deleted session does not flash as unattached.
    expect(screen.queryByRole("button", { name: `接入 ${daemonSession.remoteSessionId}` })).toBeNull();
    expect(screen.getByRole("button", { name: "接入 already-unattached" })).toBeInTheDocument();
    view.rerender({ hosts: [{ ...host, sessions: [], lastSyncedAt: "2026-12-03T08:00:05Z" }] });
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
      const props = { listHostSessions, onAttachSession: vi.fn() };
      const view = renderHub(props);
      openHostMenu();
      await act(async () => { pending[0]([]); });
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      view.rerender({ hosts: [{ ...host, sessions: [] }] });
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

  async function startRemovalRefresh() {
    let resolveRefresh!: (value: TmuxSessionInfo[]) => void;
    const listHostSessions = vi.fn()
      .mockResolvedValueOnce([{ name: "existing", windows: 1, attachedClients: 0 }])
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));
    const view = renderHub({ listHostSessions, onAttachSession: vi.fn() });
    openHostMenu();
    await screen.findByRole("button", { name: "接入 existing" });
    view.rerender({ hosts: [{ ...host, sessions: [] }] });
    expect(listHostSessions).toHaveBeenCalledTimes(2);
    return { view, listHostSessions, resolveRefresh };
  }

  it("discards a pending removal refresh after the hub unmounts", async () => {
    const { view, resolveRefresh } = await startRemovalRefresh();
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
    const { view, listHostSessions, resolveRefresh } = await startRemovalRefresh();
    const offline = { ...host, sessions: [], runtimeState: "offline" as const };
    const edited = { ...offline, host: { ...offline.host, sshPort: 2222 } };
    view.rerender({ hosts: change === "removed" ? [] : [edited] });
    // The original destination can return while the old read is still in flight.
    view.rerender({ hosts: [offline] });
    await act(async () => { resolveRefresh([{ name: "stale", windows: 1, attachedClients: 0 }]); });
    expect(listHostSessions).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "接入 stale" })).toBeNull();
  });

  it("renders summarized session titles from main, reacts to live updates, and allows inline rename and restore", async () => {
    let pushTitles: ((titles: SessionTitlesSnapshot) => void) | undefined;
    let storedTitles: SessionTitlesSnapshot = {
      "manual-1": { title: "iOS UI Redesign Planning", source: "native", updatedAt: 1 },
    };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === activityChannels.sessionTitlesGet) return storedTitles;
      if (channel === activityChannels.sessionTitleSet) {
        const { sessionId, title } = payload as { sessionId: string; title?: string };
        storedTitles = title?.trim()
          ? { ...storedTitles, [sessionId]: { title: title.trim(), source: "custom", updatedAt: 2 } }
          : { ...storedTitles, [sessionId]: { title: "iOS UI Redesign Planning", source: "native", updatedAt: 3 } };
        return storedTitles;
      }
      return undefined;
    });
    vi.stubGlobal("moshi", {
      invoke,
      onSessionTitlesChanged: (listener: (titles: SessionTitlesSnapshot) => void) => {
        pushTitles = listener;
        return () => { pushTitles = undefined; };
      },
    });

    renderHub();
    const initialRow = await waitFor(() => row("iOS UI Redesign Planning"));
    expect(initialRow).toHaveAttribute("title", "iOS UI Redesign Planning\n1");

    await act(async () => {
      pushTitles?.({ "manual-1": { title: "Agy 桌面端语音调整", source: "native", updatedAt: 2 } });
    });
    expect(row("Agy 桌面端语音调整")).toHaveAttribute("title", "Agy 桌面端语音调整\n1");

    // Rename session inline via context menu.
    fireEvent.click(contextMenu(row("Agy 桌面端语音调整"), "会话操作").getByRole("menuitem", { name: "重命名" }));
    const input = screen.getByRole("textbox", { name: "会话标题" });
    fireEvent.change(input, { target: { value: "侧边栏语义标题优化" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(row("侧边栏语义标题优化")).toBeInTheDocument());
    expect(invoke).toHaveBeenCalledWith(activityChannels.sessionTitleSet, {
      sessionId: "manual-1",
      title: "侧边栏语义标题优化",
    });

    // Restore automatic title.
    fireEvent.click(contextMenu(row("侧边栏语义标题优化"), "会话操作").getByRole("menuitem", { name: "恢复自动标题" }));
    await waitFor(() => expect(row("iOS UI Redesign Planning")).toBeInTheDocument());
    expect(invoke).toHaveBeenCalledWith(activityChannels.sessionTitleSet, {
      sessionId: "manual-1",
      title: "",
    });
  });
});
