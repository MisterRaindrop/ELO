// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot, SessionRecord, SidebarProjectsState } from "../../../shared/contracts";
import { AutopilotIcon, BotCompanionIcon, ChevronIcon, InboxIcon, PlusIcon, SlidersIcon } from "../shell/icons";
import { projectKey } from "./projects";
import { SessionHub, type SessionHubProps } from "./SessionHub";

const session: SessionRecord = { id: "s-pxf", provider: "tmux", hostId: "h1", remoteSessionId: "pxf", tmuxPane: "pxf", displayName: "pxf", cwd: "/work/example-repo", runtimeState: "ready" };
const other: SessionRecord = { ...session, id: "s-ci", hostId: "h2", remoteSessionId: "ci", tmuxPane: "ci", displayName: "ci", cwd: "/work/moshihub/src" };
const host: HostSnapshot = {
  host: { id: "h1", displayName: "host-a", address: "10.0.0.1", sshPort: 22, username: "me", authKind: "ssh-agent", preferredTransport: "mosh", createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z" },
  runtimeState: "online",
  sessions: [session],
};
const lab: HostSnapshot = { ...host, host: { ...host.host, id: "h2", displayName: "host-b", address: "10.0.0.2" }, sessions: [other] };

const botTargets = () => ({ count: 3, current: "testb", listRef: vi.fn(), actionsRef: vi.fn() });
const button = (name: string) => screen.getByRole("button", { name });

function hub(overrides: Partial<SessionHubProps> = {}): React.JSX.Element {
  return (
    <SessionHub
      appMode="work" hosts={[host, lab]} language="zh-CN"
      projects={{ directories: [], expanded: [] }}
      onSelectSession={vi.fn()} onMoveHost={vi.fn()} onDeleteSession={vi.fn()} onMoveSession={vi.fn()}
      onSyncHost={vi.fn()} onConnectHost={vi.fn()} onNewSession={vi.fn()} onSearch={vi.fn()}
      onOpenSettings={vi.fn()} onToggleBoard={vi.fn()} bots={botTargets()}
      dailyChatSection={<div>Daily chat history</div>}
      {...overrides}
    />
  );
}

function expectNavigation(names: string[]) {
  const nav = document.querySelector<HTMLElement>(".sidebar-nav-list")!;
  const buttons = within(nav).getAllByRole("button");
  expect(buttons).toHaveLength(names.length);
  names.forEach((name, index) => expect(buttons[index]).toHaveAccessibleName(name));
  const brand = buttons[0].previousElementSibling!;
  expect(brand).toHaveClass("sidebar-brand-row");
  expect(brand.querySelector("svg.elo-brand-icon")).toHaveAttribute("width", "20");
  expect(brand.querySelector(".sidebar-brand-row__name")).toHaveTextContent(/^ELO$/);
  return buttons;
}

// Compare the drawing with the native icon without coupling the test to its size or path coordinates.
function expectIcons(control: HTMLElement, icons: readonly React.JSX.Element[]) {
  const svgs = Array.from(control.querySelectorAll("svg"));
  expect(svgs).toHaveLength(icons.length);
  icons.forEach((icon, index) => {
    const reference = render(icon, { container: document.createElement("div") });
    expect(svgs[index].innerHTML).toBe(reference.container.querySelector("svg")!.innerHTML);
  });
}

function expectIcon(control: HTMLElement, icon: React.JSX.Element) {
  expectIcons(control, [icon]);
}

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Chat and Work navigation", () => {
  it("isolates daily chat and its actions while signaling background Work on the mode switch", () => {
    const chatActions = { onNewChat: vi.fn(), onOpenPlugins: vi.fn() };
    const onSearch = vi.fn();
    const onChangeAppMode = vi.fn();
    const bots = botTargets();
    const { container, rerender } = render(hub({
      appMode: "chat", chatActions, bots, onSearch, onChangeAppMode, workAttentionBadge: true,
    }));
    const [create, search, plugins] = expectNavigation(["新建", "搜索", "插件与知识库"]);
    expectIcon(create, <PlusIcon />);
    expect(search).toHaveTextContent("⌘K");
    expect(screen.getByText("Daily chat history")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Bot" })).toBeNull();
    expect(screen.queryByRole("region", { name: "项目" })).toBeNull();
    expect(container.querySelector(".flat-projects, .sidebar-workspaces-head, .sidebar-bots-subview")).toBeNull();
    expect(bots.listRef).not.toHaveBeenCalled();
    expect(bots.actionsRef).not.toHaveBeenCalled();
    fireEvent.click(create);
    fireEvent.click(search);
    fireEvent.click(plugins);
    expect(chatActions.onNewChat).toHaveBeenCalledOnce();
    expect(onSearch).toHaveBeenCalledOnce();
    expect(chatActions.onOpenPlugins).toHaveBeenCalledOnce();

    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.getByRole("tab", { name: "Chat", selected: true })).toBeVisible();
    const work = screen.getByRole("tab", { name: "Work", selected: false });
    expect(work.querySelector(".mode-switch-pill__badge")).toBeInTheDocument();
    fireEvent.click(work);
    expect(onChangeAppMode).toHaveBeenCalledExactlyOnceWith("work");
    rerender(hub({ appMode: "work", chatActions, bots, workAttentionBadge: true }));
    expect(screen.getByRole("tab", { name: "Work", selected: true })).toBeVisible();
    expect(container.querySelector(".mode-switch-pill__badge")).toBeNull();
    expect(screen.queryByText("Daily chat history")).toBeNull();
    expect(screen.getByRole("region", { name: "项目" })).toBeVisible();
  });

  it("shows exactly four Work actions above the projects, with the egg companion labeled only Bot", () => {
    const onNewSession = vi.fn();
    const onSearch = vi.fn();
    const onToggleBoard = vi.fn();
    render(hub({ appMode: "work", onNewSession, onSearch, onToggleBoard, onOpenAutopilot: vi.fn(), autopilotBadge: 2 }));
    const [create, search, board, bot] = expectNavigation(["新建任务", "搜索", "工作区看板", "Bot"]);
    expectIcon(create, <PlusIcon />);
    expect(search).toHaveTextContent("⌘K");
    expect(board).toHaveTextContent("⇧⌘B");
    expect(bot.textContent).toBe("Bot");
    expectIcon(bot, <BotCompanionIcon />);
    expect(bot.querySelector(".sidebar-nav-item__dot")).toBeInTheDocument();
    const projects = screen.getByRole("region", { name: "项目" });
    expect(bot.compareDocumentPosition(projects) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText("Autopilot")).toBeNull();
    expect(screen.queryByText("Daily chat history")).toBeNull();
    fireEvent.click(create);
    fireEvent.click(search);
    fireEvent.click(board);
    expect(onNewSession).toHaveBeenCalledExactlyOnceWith();
    expect(onSearch).toHaveBeenCalledOnce();
    expect(onToggleBoard).toHaveBeenCalledOnce();
  });

  it("keeps the view settings, inbox, and add-action icons in the workspace header", () => {
    render(hub());
    const header = screen.getByText("工作区").closest<HTMLElement>(".sidebar-workspaces-head")!;
    expect(header).toHaveTextContent(/^工作区$/);
    const controls = within(header).getAllByRole("button");
    expect(controls).toHaveLength(3);
    const [settings, inbox, add] = controls;
    expect(settings).toHaveAccessibleName("侧栏视图设置");
    expectIcon(settings, <SlidersIcon />);
    expect(inbox).toHaveAccessibleName("查看收件箱");
    expectIcon(inbox, <InboxIcon />);
    expect(add).toHaveAccessibleName("添加项目或任务");
    expectIcon(add, <PlusIcon size={15} />);
    expect(within(header).queryByRole("combobox")).toBeNull();
    fireEvent.click(settings);
    expect(screen.getByRole("dialog", { name: "侧栏视图设置" })).toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(settings).toHaveAttribute("aria-expanded", "false");
  });
});

describe("Bot sidebar", () => {
  it("stacks Bot and Autopilot with separate controls and restores projects on back", () => {
    const bots = botTargets();
    const onOpenBots = vi.fn();
    const onBackFromBots = vi.fn();
    const onOpenAutopilot = vi.fn();
    const onCreateAutopilotTask = vi.fn();
    const { container } = render(hub({ bots, onOpenBots, onBackFromBots, onOpenAutopilot, onCreateAutopilotTask }));
    expect(bots.listRef).not.toHaveBeenCalled();
    expect(bots.actionsRef).not.toHaveBeenCalled();
    fireEvent.click(button("Bot"));
    expect(onOpenBots).toHaveBeenCalledOnce();
    expect(screen.queryByRole("region", { name: "项目" })).toBeNull();
    expect(container.querySelector(".sidebar-nav-list, .sidebar-workspaces-head")).toBeNull();
    expect(screen.queryByText("Daily chat history")).toBeNull();

    const view = container.querySelector<HTMLElement>(".sidebar-bots-subview")!;
    const bot = within(view).getByRole("region", { name: "Bot" });
    const autopilot = within(view).getByRole("region", { name: "Autopilot" });
    expect(Array.from(view.children)).toEqual([button("← 返回工作区"), autopilot, bot]);
    expect(within(view).queryByRole("button", { name: "管理 →" })).toBeNull();
    expect(bot).toHaveClass("sidebar-bots-subview__section--bot");
    expectIcon(within(bot).getByRole("button", { name: "Bot" }), <BotCompanionIcon />);
    const actions = bot.querySelector(".sidebar-bots-subview__actions > .sidebar-section__actions:only-child");
    const list = bot.querySelector(".sidebar-section__bots");
    expect(actions).toBeInTheDocument();
    expect(list).toBeInTheDocument();
    expect(bots.actionsRef).toHaveBeenLastCalledWith(actions);
    expect(bots.listRef).toHaveBeenLastCalledWith(list);
    expect(autopilot).toHaveClass("sidebar-bots-subview__section--autopilot");
    const header = autopilot.querySelector<HTMLElement>(".sidebar-bots-subview__header")!;
    const title = within(header).getByRole("button", { name: "Autopilot" });
    const create = within(header).getByRole("button", { name: "新建 Autopilot 任务" });
    expect(within(header).getAllByRole("button")).toEqual([title, create]);
    expect(header.querySelector(".sidebar-bots-subview__actions > :only-child")).toBe(create);
    expect(create).toHaveAttribute("title", "新建 Autopilot 任务");
    expectIcons(title, [<AutopilotIcon />, <ChevronIcon open={false} />]);
    expectIcon(create, <PlusIcon />);
    expect(title).toHaveAttribute("aria-expanded", "false");
    expect(within(autopilot).queryByText("还没有自治任务")).toBeNull();
    fireEvent.click(title);
    expect(onOpenAutopilot).toHaveBeenCalledOnce();
    expect(title).toHaveAttribute("aria-expanded", "true");
    expectIcons(title, [<AutopilotIcon />, <ChevronIcon open />]);
    expect(within(autopilot).getByText("还没有自治任务")).toHaveClass("sidebar-autopilot-empty");
    fireEvent.click(title);
    expect(title).toHaveAttribute("aria-expanded", "false");
    expect(within(autopilot).queryByText("还没有自治任务")).toBeNull();
    fireEvent.click(create);
    expect(onCreateAutopilotTask).toHaveBeenCalledExactlyOnceWith();
    expect(title).toHaveAttribute("aria-expanded", "true");
    expect(within(autopilot).getByText("还没有自治任务")).toHaveClass("sidebar-autopilot-empty");

    fireEvent.click(button("← 返回工作区"));
    expect(onBackFromBots).toHaveBeenCalledOnce();
    expect(view).not.toBeInTheDocument();
    expect(bots.actionsRef.mock.lastCall?.[0]).toBeNull();
    expect(bots.listRef.mock.lastCall?.[0]).toBeNull();
    expectNavigation(["新建任务", "搜索", "工作区看板", "Bot"]);
    expect(button("pxf")).toHaveClass("flat-project-row");
  });

  it("reveals an externally opened conversation without offering unconfigured Autopilot", () => {
    const bots = botTargets();
    const { rerender } = render(hub({ bots }));
    rerender(hub({ bots: { ...bots, revealRequest: 1 } }));
    expect(button("← 返回工作区")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Autopilot" })).toBeNull();
    expect(screen.queryByRole("region", { name: "项目" })).toBeNull();
  });
});

describe("flat workspace groups", () => {
  it("persists collapse and expansion for just one host of a shared repository", () => {
    const hosts = [host, { ...lab, sessions: [{ ...other, cwd: session.cwd }] }];
    const onProjectsChange = vi.fn<(projects: SidebarProjectsState) => void>();
    const { rerender } = render(hub({ hosts, onProjectsChange }));
    const projects = screen.getByRole("region", { name: "项目" });
    expect(projects.querySelectorAll(".flat-projects > .flat-project-group")).toHaveLength(2);
    const toggle = button("example-repo ☁ host-a");
    expect(toggle.closest(".flat-project-group__header")).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(button("pxf")).toHaveClass("flat-project-row");
    fireEvent.click(toggle);
    expect(onProjectsChange).toHaveBeenCalledExactlyOnceWith({
      directories: [], expanded: [], collapsed: [projectKey("h1", "/work/example-repo")],
    });
    rerender(hub({ hosts, onProjectsChange, projects: onProjectsChange.mock.calls[0][0] }));
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("pxf")).toBeNull();
    expect(button("example-repo ☁ host-b")).toHaveAttribute("aria-expanded", "true");
    expect(button("ci")).toHaveClass("flat-project-row");
    fireEvent.click(toggle);
    expect(onProjectsChange).toHaveBeenNthCalledWith(2, { directories: [], expanded: [] });
    rerender(hub({ hosts, onProjectsChange, projects: onProjectsChange.mock.calls[1][0] }));
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(button("pxf")).toBeVisible();
  });

  it("temporarily reveals a collapsed project for an external selection when enabled", () => {
    const projects = { directories: [], expanded: [], collapsed: [projectKey("h1", "/work/example-repo")] };
    const { rerender } = render(hub({ projects, revealSessions: false }));
    rerender(hub({ projects, selectedSessionId: session.id, revealSessions: false }));
    expect(screen.queryByText("pxf")).toBeNull();
    rerender(hub({ projects, selectedSessionId: other.id }));
    rerender(hub({ projects, selectedSessionId: session.id }));
    expect(button("pxf")).toHaveAttribute("aria-current", "true");
    rerender(hub({ projects, selectedSessionId: other.id }));
    expect(screen.queryByText("pxf")).toBeNull();
    expect(button("ci")).toHaveAttribute("aria-current", "true");
  });

  it("folds quiet projects together and keeps the active project visible through both toggles", () => {
    const quiet: SessionRecord = { ...other, runtimeState: "completed" };
    render(hub({
      hosts: [host, { ...lab, sessions: [quiet] }],
      projects: { directories: [{ hostId: "h1", path: "/work/archive" }], expanded: [] },
    }));
    const show = "▸ 展开其余 2 个静默项目...";
    expect(button(show)).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("archive")).toBeNull();
    expect(screen.queryByText("src")).toBeNull();
    expect(button("pxf")).toBeVisible();
    fireEvent.click(button(show));
    expect(button("archive ☁ host-a")).toBeVisible();
    expect(button("src ☁ host-b")).toBeVisible();
    expect(button("ci")).toBeVisible();
    const hide = button("⌄ 收起静默项目");
    expect(hide).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(hide);
    expect(screen.queryByText("archive")).toBeNull();
    expect(screen.queryByText("ci")).toBeNull();
    expect(button(show)).toHaveAttribute("aria-expanded", "false");
    expect(button("pxf")).toBeVisible();
  });
});

describe("the workspace inbox", () => {
  it("counts waiting and unread sessions and opens them from the inbox", () => {
    const waiting = { ...other, runtimeState: "waiting" as const, attentionType: "permission" as const };
    const onSelectSession = vi.fn();
    const onAcknowledgeSession = vi.fn();
    render(hub({
      hosts: [host, { ...lab, sessions: [waiting] }],
      unreadCompletedSessionIds: new Set(["s-pxf"]),
      onSelectSession,
      onAcknowledgeSession,
    }));
    const openInbox = button("查看收件箱（2）");
    expect(openInbox).toHaveTextContent("2");
    fireEvent.click(openInbox);
    const view = screen.getByRole("region", { name: "收件箱" });
    expect(screen.queryByRole("region", { name: "项目" })).toBeNull();
    const inbox = within(view).getByRole("group", { name: "收件箱" });
    const [waitingRow, completedRow] = within(inbox).getAllByRole("listitem");
    const approval = within(waitingRow).getByRole("button", { name: "ci · 等批准" });
    expect(waitingRow).toHaveTextContent("src · host-b");
    expect(within(completedRow).getByRole("button", { name: "pxf · 已完成" })).toHaveTextContent("example-repo · host-a");
    fireEvent.click(approval);
    expect(onSelectSession).toHaveBeenCalledWith(waiting);
    expect(onAcknowledgeSession).toHaveBeenCalledWith("s-ci");
    fireEvent.click(within(view).getByRole("button", { name: "关闭收件箱（2）" }));
    expect(screen.queryByRole("region", { name: "收件箱" })).toBeNull();
    expect(screen.getByRole("region", { name: "项目" })).toBeInTheDocument();
    fireEvent.click(button("查看收件箱（2）"));
    fireEvent.keyDown(screen.getByRole("region", { name: "收件箱" }), { key: "Escape" });
    expect(screen.queryByRole("region", { name: "收件箱" })).toBeNull();
    expect(screen.getByText("pxf")).toHaveClass("flat-project-row__title");
  });
});
