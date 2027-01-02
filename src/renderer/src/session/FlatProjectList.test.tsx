// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot, SessionRecord } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import type { WorktreeEntry } from "../../../shared/worktrees";
import { SessionRuntimeContext, SessionRuntimeStore } from "../app/session-runtime";
import { FolderIcon } from "../shell/icons";
import { FlatProjectList, truncateBranchMiddle } from "./FlatProjectList";
import { formatCompactRelativeTime } from "./compact-time";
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

function workspace() {
  const hosts = [
    machine(hostId, "test-245", [working, { ...working, id: "done", remoteSessionId: "Tests", runtimeState: "completed" }]),
    machine("vm-2", "test-169", [{ ...working, hostId: "vm-2", id: "s2", remoteSessionId: "Deploy", cwd: repo }]),
    machine("mac", "Laptop", [{ ...working, hostId: "mac", id: "s3", remoteSessionId: "Shell", cwd: repo, runtimeState: "idle" }]),
  ];
  const folders = deriveFolders(hosts, { directories: [{ hostId, path: "/src/empty" }] }, [
    waiting, { ...waiting, id: "past", title: "History", cwd: "/src/archive", status: "stopped" },
  ]);
  const machines = groupWorktrees(folders, {
    [hostId]: {
      hostId, checkedAt: 1, directories: { [topic]: { repo, worktree: topic } },
      repos: [{ path: repo, worktrees: [entry(repo, "main"), entry(topic, "feature"), entry(empty, "review")] }],
    },
  }, { worktreeParents: { [worktreeKey(hostId, empty)]: worktreeKey(hostId, topic) } });
  const groups = buildFlatProjectGroups({
    folders: machines, localUser: "me", sessionNamesById: new Map(), unreadCompletedSessionIds: new Set(["done"]),
    language: "en",
  });
  return { machines, groups };
}

const groups = (): FlatProjectGroup[] => workspace().groups;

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

const row = (title: string) => screen.getByText(title, { selector: ".flat-project-row__title" }).closest("button")!;
const stylesheet = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");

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
    expect(within(button).queryByText("completed")).toBeNull();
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
    expect(screen.getByText("Show 3 more")).toBeInTheDocument();
    collapsed.mockClear();
    act(() => store.setState("quiet-7", "working"));
    expect(within(row("quiet-7")).getByLabelText("Working")).toBeInTheDocument();
    act(() => store.setUnread("quiet-6", true));
    expect(within(row("quiet-6")).getByLabelText("Unread")).toBeInTheDocument();
    expect(screen.getByText("Show 1 more")).toBeInTheDocument();
    act(() => store.setState("quiet-7", "idle"));
    act(() => store.setUnread("quiet-6", false));
    expect(screen.queryByText("quiet-7")).toBeNull();
    expect(screen.queryByText("quiet-6")).toBeNull();
    expect(screen.getByText("Show 3 more")).toBeInTheDocument();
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
  it("shows one working dot for a stopped parent, prioritizes waiting, and removes the dot on drain", () => {
    const input = props();
    const renderRow = (state?: "working" | "waiting" | "done") => {
      const current: SessionRecord = { ...working, runtimeState: "idle", agentType: "antigravity",
        hookState: { paneId: "%1", state: "idle", event: "Stop", seq: 3 },
        subagents: state ? [{ id: "proc:antigravity:1", source: "process-tree", agent: "antigravity", detail: "task-9", state, updatedAtMs: 3 }] : [] };
      const folders = deriveFolders([machine(hostId, "mac", [current])], {}, []);
      const groups = buildFlatProjectGroups({ folders: groupWorktrees(folders, {}, {}), localUser: "me", sessionNamesById: new Map(), language: "en" });
      return <FlatProjectList {...input} groups={groups} />;
    };
    const { rerender } = render(renderRow("working"));
    expect(within(row("Build")).getByLabelText("Working")).toHaveClass("elo-status-dot--working");
    rerender(renderRow("waiting"));
    expect(within(row("Build")).getByLabelText("Waiting")).toHaveClass("elo-status-dot--waiting");
    rerender(renderRow("done"));
    expect(row("Build").querySelector(".elo-status-dot")).toBeNull();
    rerender(renderRow());
    expect(row("Build").querySelector(".elo-status-dot")).toBeNull();
  });

  it("disambiguates identical repos, flattens nested worktrees and renders only the appropriate status dot", () => {
    const input = props();
    const { container, rerender } = render(<FlatProjectList {...input} selectedSessionId="run" />);
    expect(screen.getAllByText("cloudberry")).toHaveLength(3);
    expect(container.querySelectorAll(".flat-project-group__host")).toHaveLength(0);
    rerender(<FlatProjectList {...input} selectedSessionId="run" showHost />);
    expect([...container.querySelectorAll(".flat-project-group__host")].map((node) => node.textContent))
      .toEqual(["test-245", "test-169", "· local"]);
    expect([...container.querySelectorAll(".flat-project-group__host")].slice(0, 2).every((node) => Boolean(node.querySelector("svg")))).toBe(true);
    const build = row("Build");
    expect(build).toHaveClass("flat-project-row--active");
    expect(build).toHaveAttribute("aria-current", "true");
    expect(build.parentElement).toHaveClass("flat-project-group__items");
    expect(row("review").parentElement).toBe(build.parentElement);
    for (const button of container.querySelectorAll(".flat-project-row")) {
      expect(button.firstElementChild).toHaveClass("flat-project-row__title");
      expect(button.querySelector("img, .agent-glyph")).toBeNull();
      expect(button.querySelectorAll(":scope > svg")).toHaveLength(0);
      expect(button.querySelectorAll(".elo-status-dot").length).toBeLessThanOrEqual(1);
    }
    const buildBranch = build.querySelector(".flat-project-row__branch")!;
    expect(buildBranch).toHaveTextContent("feature");
    expect(buildBranch.querySelector("svg")).toBeInTheDocument();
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

  it("shows whether a project is open with its folder icon alone", () => {
    render(<FlatProjectList {...props()} />);
    const toggle = screen.getByRole("button", { name: "cloudberry · local" });
    const icon = (open: boolean) => renderToStaticMarkup(<FolderIcon size={16} open={open} />);
    expect(icon(true)).not.toBe(icon(false));
    expect(toggle.firstElementChild).toContainHTML(icon(true));
    expect(toggle.textContent).toBe("cloudberry");
    fireEvent.click(toggle);
    expect(toggle.firstElementChild).toContainHTML(icon(false));
    expect(toggle.textContent).toBe("cloudberry");
  });

  it("hides host badges by default and labels a local project with its host only in a mixed list when showHost is enabled", () => {
    const { groups: all, machines } = workspace();
    const active = all.filter((group) => group.active);
    const local = active.filter((group) => group.isLocal);
    const hosts = () => [...document.querySelectorAll(".flat-project-group__host")].map((node) => node.textContent);
    const filed = (list: FlatProjectGroup[]) => [{ key: "folder", name: "Filed", groups: list, items: [] }];
    const { rerender } = render(<FlatProjectList {...props()} machines={machines} />);
    expect(hosts()).toEqual([]);
    rerender(<FlatProjectList {...props()} machines={machines} showHost />);
    expect(hosts()).toEqual(["test-245", "test-169"]);
    const toggle = screen.getByRole("button", { name: "cloudberry · local" });
    expect(toggle.textContent).toBe("cloudberry");
    expect(within(toggle.parentElement!).getByRole("button", { name: "New session here · cloudberry · local" })).toBeInTheDocument();
    rerender(<FlatProjectList {...props()} groups={local} showHost />);
    expect(hosts()).toEqual([]);
    rerender(<FlatProjectList {...props()} groups={[]} folders={filed(local)} showHost />);
    expect(hosts()).toEqual([]);
    rerender(<FlatProjectList {...props()} groups={[]} folders={filed(active)} showHost />);
    expect(hosts()).toEqual(["test-245", "test-169", "· local"]);
  });

  it("spells out only states worth a look, and keeps the time and optional worktree badge beside them", () => {
    const [project] = runtimeGroups(1);
    const resting = ["ready", "idle", "completed"] as const;
    const notable = ["connecting", "failed", "disconnected", "unavailable", "unknown"] as const;
    const items = [...resting, ...notable].map((runtimeState) => ({
      ...project.items[0], id: runtimeState, title: `${runtimeState} row`, activityMs: Date.now() - 3 * 60 * 60_000,
      session: { ...working, id: runtimeState, runtimeState },
    }));
    const list = (hideWorktrees: boolean) => <FlatProjectList {...props()} groups={[{ ...project, items }]} foldIdleGroups={false}
      maxVisibleItemsPerGroup={0} hideWorktrees={hideWorktrees} sessionState={(session) => `is ${session.runtimeState}`} />;
    const meta = (state: string) => [...row(`${state} row`).querySelectorAll(".flat-project-row__meta > *")].map((node) => node.textContent);
    const { rerender } = render(list(true));
    for (const state of resting) expect(meta(state)).toEqual(["3h"]);
    for (const state of notable) expect(meta(state)).toEqual([`is ${state}`, "3h"]);
    for (const state of [...resting, ...notable]) {
      expect(row(`${state} row`)).toHaveAttribute("aria-description", `is ${state}`);
      expect(row(`${state} row`).title).toContain(`is ${state}`);
    }
    rerender(list(false));
    expect(meta("idle")).toEqual(["feature", "3h"]);
    expect(meta("failed")).toEqual(["feature", "is failed", "3h"]);
  });

  it("lines a project's label, sessions and overflow up on one edge", () => {
    render(<style>{stylesheet("./flat-project-list.css")}</style>);
    const [project] = runtimeGroups(8);
    const px = (element: Element, property: string) => parseFloat(getComputedStyle(element).getPropertyValue(property));
    const { container, rerender } = render(<FlatProjectList {...props()} groups={[project]} selectedSessionId="quiet-0" />);
    const toggle = container.querySelector(".flat-project-group__toggle")!;
    const label = px(toggle.parentElement!, "padding-left") + Number(toggle.querySelector("svg")!.getAttribute("width")) + px(toggle, "gap");
    expect(label).toBe(34);
    expect(px(row("quiet-0"), "padding-left")).toBe(label);
    expect(px(screen.getByRole("button", { name: "Show 3 more sessions" }), "padding-left")).toBe(label);
    // Selecting a row must not change its weight, or its title would change width.
    expect(row("quiet-0")).toHaveClass("flat-project-row--active");
    expect(getComputedStyle(row("quiet-0")).fontWeight).toBe(getComputedStyle(row("quiet-1")).fontWeight);
    // Without a project header above it, a row keeps the list's own inset.
    rerender(<FlatProjectList {...props()} sections={[{ key: "todo", label: "Todo", items: project.items.slice(0, 1) }]} />);
    expect(px(row("quiet-0"), "padding-left")).toBe(10);
  });

  it("sets the tree's type size with two classes, since the sidebar's button reset outranks one", () => {
    // jsdom ignores specificity, so a computed size would pass even when Chromium never paints it.
    expect(stylesheet("./session-hub.css")).toMatch(/\n\.session-hub button \{\s*font: inherit;/);
    for (const name of ["flat-project-group__toggle", "flat-project-group__more", "flat-project-row"]) {
      expect(stylesheet("./flat-project-list.css")).toMatch(new RegExp(`\\n\\.flat-projects \\.${name}(,[^{}]*)? \\{\\s*font-size: var\\(--uk-t-ui\\);`));
    }
  });

  it("reveals the add action on header hover and uses the tree spacing and status colors", () => {
    const styles = ["../shell/redesign-tokens.css", "./flat-project-list.css"].map(stylesheet).join("\n");
    render(<style>{styles}</style>);
    const { container } = render(<FlatProjectList {...props()} />);
    const header = container.querySelector(".flat-project-group__header")!;
    const add = header.querySelector(".flat-project-group__add")!;
    expect(getComputedStyle(add).opacity).toBe("0");
    fireEvent.mouseOver(header);
    // jsdom caches computed styles across mouseover until the DOM changes.
    header.setAttribute("data-test-refresh", "");
    expect(getComputedStyle(add).opacity).toBe("1");
    expect(getComputedStyle(row("Build")).minHeight).toBe("31px");
    expect(getComputedStyle(row("Build").parentElement!).gap).toBe("1px");
    expect(getComputedStyle(document.querySelector(".flat-projects")!).gap).toBe("3px");
    expect(stylesheet("./flat-project-list.css")).toContain(
      ".flat-projects > .flat-project-group:has(.flat-project-group__items:not(:empty)) + *",
    );
    const dot = (title: string) => getComputedStyle(within(row(title)).getByRole("img"));
    expect(dot("Build").background).toBe("var(--elo-blue)");
    expect(dot("Build").animation).toContain("elo-dot-pulse");
    expect(dot("Check plan").background).toBe("var(--elo-orange)");
    expect(dot("Tests").background).toBe("var(--elo-accent)");
  });

  it("passes the original records, correct new-session paths and exact menu targets and coordinates", () => {
    const input = props();
    render(<FlatProjectList {...input} />);
    const header = screen.getByRole("button", { name: "cloudberry ☁ test-245" }).closest<HTMLElement>(".flat-project-group__header")!;
    fireEvent.mouseEnter(header);
    const add = within(header).getByRole("button", { name: /New session here/ });
    expect(add).toHaveClass("flat-project-group__add");
    expect(add).toHaveAttribute("title", "New session here · cloudberry");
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
    ["zh-CN", "展开其余 3 个", "展开其余 3 个会话", "收起"],
    ["en", "Show 3 more", "Show 3 more sessions", "Show less"],
  ] as const)("folds overflow idle sessions past 5 per project and expands/collapses in %s", (language, moreText, moreLabel, lessLabel) => {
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
    expect(more.textContent).toBe(moreText);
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
    expect(screen.getByRole("button", { name: "展开其余 1 个会话" })).toBeInTheDocument();
  });

  it("formats and displays Agy-style compact relative last-activity timestamps on sidebar rows", () => {
    const now = Date.UTC(2026, 11, 27, 12, 0, 0);
    expect(formatCompactRelativeTime(0, now)).toBeUndefined();
    expect(formatCompactRelativeTime(now - 30_000, now)).toBe("now");
    expect(formatCompactRelativeTime(now - 5 * 60_000, now)).toBe("5m");
    expect(formatCompactRelativeTime(now - 60 * 60_000, now)).toBe("1h");
    expect(formatCompactRelativeTime(now - 2 * 24 * 60 * 60_000, now)).toBe("2d");
    expect(formatCompactRelativeTime(now - 65 * 24 * 60 * 60_000, now)).toBe("2mo");
    expect(formatCompactRelativeTime(now - 400 * 24 * 60 * 60_000, now)).toBe("1y");

    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      const timedGroup: FlatProjectGroup = {
        key: "mac\0/src/cloudberry",
        directoryKey: "mac\0/src/cloudberry",
        repo: "cloudberry",
        hostId: "mac",
        hostName: "Laptop",
        isLocal: true,
        directoryPath: repo,
        active: true,
        items: [
          {
            id: "active-now", kind: "session", title: "Chinese Greeting", status: "working",
            hostId: "mac", directoryPath: repo, directoryKey: "mac\0/src/cloudberry",
            session: { ...working, id: "active-now", hostId: "mac", runtimeState: "working", lastActivityAt: new Date(now - 3 * 3600_000).toISOString() },
            activityMs: now - 3 * 3600_000,
          },
          {
            id: "hour-ago", kind: "chat", title: "Simple Greeting", status: "idle",
            hostId: "mac", directoryPath: repo, directoryKey: "mac\0/src/cloudberry",
            chat: { ...waiting, id: "hour-ago", hostId: "mac", title: "Simple Greeting", status: "idle", updatedAt: new Date(now - 60 * 60_000).toISOString() },
            activityMs: now - 60 * 60_000,
          },
          {
            id: "days-ago", kind: "chat", title: "iOS UI Redesign Planning", status: "idle",
            hostId: "mac", directoryPath: repo, directoryKey: "mac\0/src/cloudberry",
            chat: { ...waiting, id: "days-ago", hostId: "mac", title: "iOS UI Redesign Planning", status: "idle", updatedAt: new Date(now - 2 * 24 * 60 * 60_000).toISOString() },
            activityMs: now - 2 * 24 * 60 * 60_000,
          },
          {
            id: "no-timestamp", kind: "chat", title: "Untimed", status: "idle",
            hostId: "mac", directoryPath: repo, directoryKey: "mac\0/src/cloudberry",
            chat: { ...waiting, id: "no-timestamp", hostId: "mac", title: "Untimed", status: "idle" },
            activityMs: 0,
          },
        ],
      };

      render(<FlatProjectList {...props()} groups={[timedGroup]} hideWorktrees />);
      const activeTime = row("Chinese Greeting").querySelector(".flat-project-row__time");
      expect(activeTime).toHaveTextContent("now");
      expect(activeTime).toHaveAttribute("aria-hidden", "true");
      expect(row("Simple Greeting").querySelector(".flat-project-row__time")).toHaveTextContent("1h");
      expect(row("iOS UI Redesign Planning").querySelector(".flat-project-row__time")).toHaveTextContent("2d");
      expect(row("Untimed").querySelector(".flat-project-row__time")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("middle-truncates long branch names while keeping the full branch name in the tooltip", () => {
    expect(truncateBranchMiddle("feature/short")).toBe("feature/short");
    const longBranch = "codex/fix-sidebar-hover-ELO-9421";
    const truncated = truncateBranchMiddle(longBranch);
    expect(truncated.length).toBeLessThanOrEqual(22);
    expect(truncated).toContain("…");
    expect(truncated.startsWith("codex/")).toBe(true);
    expect(truncated.endsWith("ELO-9421")).toBe(true);

    const [project] = runtimeGroups(1);
    const items = [{ ...project.items[0]!, branch: longBranch }];
    render(<FlatProjectList {...props()} groups={[{ ...project, items }]} />);
    const branchEl = row("quiet-0").querySelector(".flat-project-row__branch")!;
    expect(branchEl).toHaveTextContent(truncated);
    expect(branchEl).toHaveAttribute("title", expect.stringContaining(longBranch));
  });
});
