// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot, SessionRecord } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import type { WorktreeEntry } from "../../../shared/worktrees";
import { SessionRuntimeContext, SessionRuntimeStore } from "../app/session-runtime";
import { FlatProjectList } from "./FlatProjectList";
import { buildFlatProjectGroups, type FlatProjectGroup } from "./flat-project-groups";
import { deriveFolders } from "./folders";
import { groupWorktrees, worktreeKey } from "./worktree-groups";

afterEach(cleanup);

const repo = "/src/cloudberry";
const hostId = "vm-1";
const topic = "/wt/feature";
const empty = "/wt/review";
const working: SessionRecord = {
  id: "run", hostId, remoteSessionId: "Build", provider: "tmux", cwd: topic, runtimeState: "working",
};
const waiting: StructuredChatSummary = {
  id: "chat", hostId, agent: "codex", title: "Check plan", status: "waiting", cwd: topic, createdAt: "",
};
const entry = (path: string, branch: string): WorktreeEntry => ({
  path, branch, main: path === repo, bare: false, locked: false, prunable: false, moshi: path !== repo,
});

function machine(id: string, displayName: string, sessions: SessionRecord[]): HostSnapshot {
  return {
    host: {
      id, displayName, address: id === "mac" ? "127.0.0.1" : displayName, username: "me", sshPort: 22,
      authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
    },
    runtimeState: "online",
    sessions,
  };
}

function groups(): FlatProjectGroup[] {
  const hosts = [
    machine(hostId, "test-245", [working, { ...working, id: "done", remoteSessionId: "Tests", runtimeState: "completed" }]),
    machine("vm-2", "test-169", [{ ...working, hostId: "vm-2", id: "s2", remoteSessionId: "Deploy", cwd: repo }]),
    machine("mac", "Laptop", [{ ...working, hostId: "mac", id: "s3", remoteSessionId: "Shell", cwd: repo, runtimeState: "idle" }]),
  ];
  const folders = deriveFolders(hosts, { directories: [{ hostId, path: "/src/empty" }] }, [
    waiting, { ...waiting, id: "past", title: "History", cwd: "/src/archive", status: "stopped" },
  ]);
  const grouped = groupWorktrees(folders, {
    [hostId]: {
      hostId, checkedAt: 1, directories: { [topic]: { repo, worktree: topic } },
      repos: [{ path: repo, worktrees: [entry(repo, "main"), entry(topic, "feature"), entry(empty, "review")] }],
    },
  }, { worktreeParents: { [worktreeKey(hostId, empty)]: worktreeKey(hostId, topic) } });
  return buildFlatProjectGroups({
    folders: grouped, localUser: "me", sessionNamesById: new Map(), unreadCompletedSessionIds: new Set(["done"]),
    language: "en",
  });
}

function props() {
  return {
    groups: groups(),
    language: "en" as const,
    onNewSession: vi.fn(),
    onSelectSession: vi.fn(),
    onSelectChat: vi.fn(),
    onSessionMenu: vi.fn(),
    onChatMenu: vi.fn(),
    onWorktreeMenu: vi.fn(),
    onDirectoryMenu: vi.fn(),
  };
}

const row = (title: string) => screen.getByText(title).closest("button")!;

function runtimeGroups(count: number): FlatProjectGroup[] {
  const project = groups().find((group) => group.items.some((item) => item.id === "run"))!;
  const template = project.items.find((item) => item.id === "run")!;
  const items = Array.from({ length: count }, (_, i) => {
    const id = `quiet-${i}`;
    const session: SessionRecord = { ...working, id, runtimeState: "completed" };
    return { ...template, id, session, title: id, status: "idle" as const };
  });
  return [
    { ...project, key: "quiet", repo: "Quiet", items, active: false },
    { ...project, items: project.items.filter((item) => !item.session) },
  ];
}

describe("FlatProjectList runtime subscriptions", () => {
  it("checks a single folded session and repartitions only when the first or last contributor changes", () => {
    const store = new SessionRuntimeStore();
    const get = vi.spyOn(store, "get");
    const collapsed = vi.fn(() => true);
    render(<SessionRuntimeContext.Provider value={store}>
      <FlatProjectList {...props()} groups={runtimeGroups(1000)} isGroupCollapsed={collapsed} />
    </SessionRuntimeContext.Provider>);
    expect(get).toHaveBeenCalledTimes(1000);
    expect(screen.queryByText("Quiet")).toBeNull();
    get.mockClear();
    act(() => store.setState("quiet-999", "working"));
    expect(new Set(get.mock.calls.map(([id]) => id))).toEqual(new Set(["quiet-999"]));
    expect(screen.getByText("Quiet")).toBeInTheDocument();
    collapsed.mockClear();
    act(() => store.setUnread("quiet-998", true));
    act(() => store.setState("quiet-999", "completed"));
    expect(collapsed).not.toHaveBeenCalled();
    expect(screen.getByText("Quiet")).toBeInTheDocument();
    act(() => store.setUnread("quiet-998", false));
    expect(screen.queryByText("Quiet")).toBeNull();
  });

  it("subscribes only terminal dots and leaves the selected project visible", () => {
    const store = new SessionRuntimeStore();
    const subscribe = vi.spyOn(store, "subscribeRow");
    render(<SessionRuntimeContext.Provider value={store}>
      <FlatProjectList {...props()} groups={runtimeGroups(1)} selectedSessionId="quiet-0" />
    </SessionRuntimeContext.Provider>);
    expect(subscribe.mock.calls.map(([id]) => id)).toEqual(["quiet-0"]);
    expect(within(row("Check plan")).getByLabelText("Waiting")).toBeInTheDocument();
    expect(row("review")).toBeInTheDocument();
    act(() => store.setState("quiet-0", "working"));
    expect(within(row("quiet-0")).getByLabelText("Working")).toBeInTheDocument();
    act(() => store.remove("quiet-0"));
    expect(within(row("quiet-0")).queryByRole("img")).toBeNull();
  });

  it("keeps the idle label and accessible description in sync with the live dot", () => {
    const store = new SessionRuntimeStore();
    render(<SessionRuntimeContext.Provider value={store}>
      <FlatProjectList {...props()} groups={runtimeGroups(1)} selectedSessionId="quiet-0"
        sessionState={(session) => session.runtimeState} />
    </SessionRuntimeContext.Provider>);
    const button = row("quiet-0");
    expect(button).toHaveAttribute("aria-description", "completed");
    act(() => store.setState("quiet-0", "working"));
    expect(button).not.toHaveAttribute("aria-description");
    expect(within(button).queryByText("completed")).toBeNull();
    expect(within(button).getByLabelText("Working")).toBeInTheDocument();
    act(() => store.setState("quiet-0", "idle"));
    expect(button).toHaveAttribute("aria-description", "idle");
    expect(button).toHaveAttribute("title", "quiet-0\nidle");
    expect(within(button).queryByLabelText("Working")).toBeNull();
  });

  it.each(["project", "folder"] as const)("reveals live overflow rows in a %s without repartitioning other projects", (placement) => {
    const store = new SessionRuntimeStore();
    const collapsed = vi.fn(() => false);
    const [quiet, busy] = runtimeGroups(8);
    const filed = placement === "folder";
    render(<SessionRuntimeContext.Provider value={store}>
      <FlatProjectList {...props()} groups={filed ? [busy] : [quiet, busy]}
        folders={filed ? [{ key: "folder", name: "Filed", groups: [quiet], items: [] }] : []}
        selectedSessionId="quiet-0" isGroupCollapsed={collapsed} />
    </SessionRuntimeContext.Provider>);
    expect(screen.getByText("▸ Show 3 more")).toBeInTheDocument();
    collapsed.mockClear();
    act(() => store.setState("quiet-7", "working"));
    expect(within(row("quiet-7")).getByLabelText("Working")).toBeInTheDocument();
    act(() => store.setUnread("quiet-6", true));
    expect(within(row("quiet-6")).getByLabelText("Unread")).toBeInTheDocument();
    expect(screen.getByText("▸ Show 1 more")).toBeInTheDocument();
    act(() => store.setState("quiet-7", "idle"));
    act(() => store.setUnread("quiet-6", false));
    expect(screen.queryByText("quiet-7")).toBeNull();
    expect(screen.queryByText("quiet-6")).toBeNull();
    expect(screen.getByText("▸ Show 3 more")).toBeInTheDocument();
    expect(collapsed).not.toHaveBeenCalled();
  });

  it("catches a transition between rendering and attaching the subscription", () => {
    const store = new SessionRuntimeStore();
    function StartWork() {
      useLayoutEffect(() => store.setState("quiet-0", "working"), []);
      return null;
    }
    render(<SessionRuntimeContext.Provider value={store}>
      <FlatProjectList {...props()} groups={runtimeGroups(2)} />
      <StartWork />
    </SessionRuntimeContext.Provider>);
    expect(within(row("quiet-0")).getByLabelText("Working")).toBeInTheDocument();
  });
});

describe("FlatProjectList", () => {
  it("disambiguates identical repos, flattens nested worktrees and renders only the appropriate status dot", () => {
    const input = props();
    const { container, rerender } = render(<FlatProjectList {...input} selectedSessionId="run" />);
    expect(screen.getAllByText("cloudberry")).toHaveLength(3);
    expect([...container.querySelectorAll(".flat-project-group__host")].map((node) => node.textContent))
      .toEqual(["☁ test-245", "☁ test-169", "· local"]);
    const build = row("Build");
    expect(build).toHaveClass("flat-project-row--active");
    expect(build).toHaveAttribute("aria-current", "true");
    expect(build.parentElement).toHaveClass("flat-project-group__items");
    expect(row("review").parentElement).toBe(build.parentElement);
    for (const button of container.querySelectorAll(".flat-project-row")) {
      expect(button.firstElementChild).toHaveClass("flat-project-row__title");
      expect(button.querySelector("svg, img, .agent-glyph")).toBeNull();
      expect(button.querySelectorAll(".elo-status-dot").length).toBeLessThanOrEqual(1);
    }
    expect(within(build).getByText("⎇ feature")).toHaveClass("flat-project-row__branch");
    expect(within(build).getByLabelText("Working")).toHaveClass("elo-status-dot--working");
    expect(within(row("Check plan")).getByLabelText("Waiting")).toHaveClass("elo-status-dot--waiting");
    expect(within(row("Tests")).getByLabelText("Unread")).toHaveClass("elo-status-dot--unread");
    expect(row("Shell").querySelector(".elo-status-dot, .flat-project-row__branch")).toBeNull();
    expect(row("review").querySelector(".elo-status-dot")).toBeNull();
    rerender(<FlatProjectList {...input} activeChatId="chat" language="zh-CN" />);
    expect(row("Build")).not.toHaveClass("flat-project-row--active");
    expect(row("Check plan")).toHaveClass("flat-project-row--active");
    expect(within(row("Check plan")).getByLabelText("等待处理")).toBeInTheDocument();
  });

  it("reveals the add action on header hover and uses the v6 spacing and status colors", () => {
    const styles = ["../shell/redesign-tokens.css", "./flat-project-list.css"]
      .map((file) => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n");
    render(<style>{styles}</style>);
    const { container } = render(<FlatProjectList {...props()} />);
    const header = container.querySelector(".flat-project-group__header")!;
    const add = header.querySelector(".flat-project-group__add")!;
    expect(getComputedStyle(add).opacity).toBe("0");
    fireEvent.mouseOver(header);
    // jsdom caches computed styles across mouseover until the DOM changes.
    header.setAttribute("data-test-refresh", "");
    expect(getComputedStyle(add).opacity).toBe("1");
    expect(getComputedStyle(row("Build")).minHeight).toContain("--elo-row-min-height");
    expect(getComputedStyle(document.querySelector(".flat-projects")!).gap).toContain("--elo-group-gap");
    const dot = (title: string) => getComputedStyle(within(row(title)).getByRole("img"));
    expect(dot("Build").background).toBe("var(--elo-blue)");
    expect(dot("Build").animation).toContain("elo-dot-pulse");
    expect(dot("Check plan").background).toBe("var(--elo-orange)");
    expect(dot("Tests").background).toBe("var(--elo-accent)");
  });

  it("passes the original records, correct new-session paths and exact menu targets and coordinates", () => {
    const input = props();
    render(<FlatProjectList {...input} />);
    const header = screen.getByText("☁ test-245").closest<HTMLElement>(".flat-project-group__header")!;
    fireEvent.mouseEnter(header);
    const add = within(header).getByRole("button", { name: /New session here/ });
    expect(add).toHaveClass("flat-project-group__add");
    fireEvent.click(add);
    fireEvent.click(row("Build"));
    fireEvent.click(row("Check plan"));
    fireEvent.click(row("review"));
    expect(input.onNewSession.mock.calls).toEqual([
      [{ hostId, directory: repo }], [{ hostId, directory: empty, fromWorktree: true }],
    ]);
    expect(input.onSelectSession).toHaveBeenCalledExactlyOnceWith(working);
    expect(input.onSelectChat).toHaveBeenCalledExactlyOnceWith(waiting);
    const point = { clientX: 15, clientY: 43 };
    for (const target of [header, row("Build"), row("Check plan"), row("review")]) {
      expect(fireEvent.contextMenu(target, point)).toBe(false);
    }
    expect(input.onDirectoryMenu).toHaveBeenCalledExactlyOnceWith("vm-1\0/src/cloudberry", 15, 43);
    expect(input.onSessionMenu).toHaveBeenCalledExactlyOnceWith("run", 15, 43);
    expect(input.onChatMenu).toHaveBeenCalledExactlyOnceWith("chat", 15, 43);
    expect(input.onWorktreeMenu).toHaveBeenCalledExactlyOnceWith(worktreeKey(hostId, empty), 15, 43);
  });

  it.each([
    ["en", "▸ Show 2 silent projects...", "⌄ Hide silent projects"],
    ["zh-CN", "▸ 展开其余 2 个静默项目...", "⌄ 收起静默项目"],
  ] as const)("folds silent projects at the bottom in %s", (language, show, hide) => {
    render(<FlatProjectList {...props()} language={language} />);
    expect(screen.queryByText("History")).toBeNull();
    expect(screen.queryByText("empty")).toBeNull();
    fireEvent.click(screen.getByText(show));
    expect(screen.getByText("History")).toBeInTheDocument();
    expect(screen.getByText("empty")).toBeInTheDocument();
    expect(screen.getByText(hide)).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByText(hide));
    expect(screen.queryByText("History")).toBeNull();
    expect(screen.getByText(show)).toHaveAttribute("aria-expanded", "false");
  });

  it("distinguishes quiet lists and disabled folding", () => {
    const input = props();
    const quiet = input.groups.filter((group) => !group.active);
    const { rerender } = render(<FlatProjectList {...input} groups={quiet} />);
    expect(screen.getByText("History")).toBeInTheDocument();
    expect(screen.queryByText("empty")).toBeNull();
    rerender(<FlatProjectList {...input} foldIdleGroups={false} />);
    expect(screen.getByText("empty")).toBeInTheDocument();
    expect(screen.queryByText(/silent projects/)).toBeNull();
  });

  it.each([
    ["en", "No projects"],
    ["zh-CN", "暂无项目"],
  ] as const)("shows only the empty project message in %s", (language, message) => {
    render(<FlatProjectList {...props()} groups={[]} language={language} />);
    const emptyState = screen.getByText(message);
    expect(emptyState).toHaveClass("flat-projects__empty");
    expect(emptyState.querySelector("button")).toBeNull();
  });

  it("collapses a single host locally and leaves controlled toggles to the parent", () => {
    const input = props();
    const { rerender } = render(<FlatProjectList {...input} />);
    const toggle = screen.getByRole("button", { name: "cloudberry ☁ test-245" });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Build")).toBeNull();
    expect(screen.getByText("Deploy")).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.getByText("Build")).toBeInTheDocument();
    const onToggleGroup = vi.fn();
    rerender(<FlatProjectList {...input} isGroupCollapsed={() => false} onToggleGroup={onToggleGroup} />);
    fireEvent.click(toggle);
    expect(onToggleGroup).toHaveBeenCalledExactlyOnceWith("vm-1\0/src/cloudberry");
    expect(screen.getByText("Build")).toBeInTheDocument();
    rerender(<FlatProjectList {...input} isGroupCollapsed={(key) => key === input.groups[0].key} onToggleGroup={onToggleGroup} />);
    expect(screen.queryByText("Build")).toBeNull();
  });

  it("displays semantic title and shows the combined tooltip when tooltip metadata is provided", () => {
    const input = props();
    const customGroups = input.groups.map((group, index) => index === 0 ? {
      ...group,
      items: group.items.map((item) => item.id === "run"
        ? { ...item, title: "Agy 桌面端语音调整", tooltip: "Agy 桌面端语音调整\nELO-25b8f153-antigravity" }
        : item),
    } : group);
    render(<FlatProjectList {...input} groups={customGroups} />);
    const titled = row("Agy 桌面端语音调整");
    expect(titled).toHaveAttribute("title", "Agy 桌面端语音调整\nELO-25b8f153-antigravity");
  });

  it.each([
    ["zh-CN", "▸ 展开其余 3 个会话", "⌄ 收起"],
    ["en", "▸ Show 3 more", "⌄ Show less"],
  ] as const)("folds overflow idle sessions past 5 per project and expands/collapses in %s", (language, moreLabel, lessLabel) => {
    const items = Array.from({ length: 8 }, (_, index) => ({
      id: `s-${index + 1}`,
      kind: "session" as const,
      title: `Conversation ${index + 1}`,
      status: "idle" as const,
      hostId: "mac",
      directoryPath: repo,
      directoryKey: "mac\0/src/cloudberry",
      session: { ...working, hostId: "mac", id: `s-${index + 1}`, remoteSessionId: `s-${index + 1}`, runtimeState: "idle" as const },
      activityMs: 1_000 - index,
    }));
    const overflowGroup: FlatProjectGroup = {
      key: "mac\0/src/cloudberry",
      directoryKey: "mac\0/src/cloudberry",
      repo: "cloudberry",
      hostId: "mac",
      hostName: "Laptop",
      isLocal: true,
      directoryPath: repo,
      active: true,
      items,
    };
    render(<FlatProjectList {...props()} groups={[overflowGroup]} language={language} />);
    expect(screen.getByText("Conversation 1")).toBeInTheDocument();
    expect(screen.getByText("Conversation 5")).toBeInTheDocument();
    expect(screen.queryByText("Conversation 6")).toBeNull();
    expect(screen.queryByText("Conversation 8")).toBeNull();

    const more = screen.getByRole("button", { name: moreLabel });
    expect(more).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(more);
    expect(screen.getByText("Conversation 6")).toBeInTheDocument();
    expect(screen.getByText("Conversation 8")).toBeInTheDocument();

    const less = screen.getByRole("button", { name: lessLabel });
    expect(less).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(less);
    expect(screen.queryByText("Conversation 6")).toBeNull();
    expect(screen.getByRole("button", { name: moreLabel })).toBeInTheDocument();
  });

  it("keeps selected and active rows visible even when positioned past the 5-item fold limit", () => {
    const items = Array.from({ length: 8 }, (_, index) => ({
      id: `s-${index + 1}`,
      kind: "session" as const,
      title: `Conversation ${index + 1}`,
      status: index === 6 ? "working" as const : "idle" as const,
      hostId: "mac",
      directoryPath: repo,
      directoryKey: "mac\0/src/cloudberry",
      session: { ...working, hostId: "mac", id: `s-${index + 1}`, remoteSessionId: `s-${index + 1}`, runtimeState: index === 6 ? "working" as const : "idle" as const },
      activityMs: 1_000 - index,
    }));
    const overflowGroup: FlatProjectGroup = {
      key: "mac\0/src/cloudberry",
      directoryKey: "mac\0/src/cloudberry",
      repo: "cloudberry",
      hostId: "mac",
      hostName: "Laptop",
      isLocal: true,
      directoryPath: repo,
      active: true,
      items,
    };
    render(<FlatProjectList {...props()} groups={[overflowGroup]} selectedSessionId="s-8" language="zh-CN" />);
    // Items 1..5 + active item 7 + selected item 8 remain visible; only idle item 6 is folded.
    expect(screen.getByText("Conversation 5")).toBeInTheDocument();
    expect(screen.queryByText("Conversation 6")).toBeNull();
    expect(screen.getByText("Conversation 7")).toBeInTheDocument();
    expect(screen.getByText("Conversation 8")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "▸ 展开其余 1 个会话" })).toBeInTheDocument();
  });
});
