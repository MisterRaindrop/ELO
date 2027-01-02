// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activityChannels } from "../../../shared/activity";
import type { HostSnapshot, SessionRecord } from "../../../shared/contracts";
import { SessionHub } from "../session/SessionHub";
import { ActivityPanel, ActivityReviewDiffContext } from "./ActivityPanel";
import { resetActivityPreviewsForTests } from "./activity-preview";
import { ACTIVITY_STORAGE_KEY, resetActivityStoreForTests } from "./activity-store";
import { buildActivityThreads, noActivityMarks } from "./activity-threads";

const hostRecord = (id: string, name: string): HostSnapshot["host"] => ({
  id, displayName: name, address: `${id}.test`, sshPort: 22, username: "me", authKind: "ssh-agent", preferredTransport: "mosh", createdAt: "", updatedAt: "",
});
const at = (minute: number): string => new Date(Date.now() - minute * 60_000).toISOString();
const done: SessionRecord = {
  id: "s-done", provider: "tmux", hostId: "h1", remoteSessionId: "done", displayName: "fix-login", cwd: "/work/moshihub",
  agentType: "claude", runtimeState: "idle", hookState: { paneId: "%1", state: "idle", seq: 7, event: "Stop" }, lastActivityAt: at(3),
};
const working: SessionRecord = {
  id: "s-work", provider: "tmux", hostId: "h1", remoteSessionId: "work", displayName: "refactor", cwd: "/work/example-repo",
  agentType: "codex", runtimeState: "working", hookState: { paneId: "%2", state: "working", seq: 4, event: "PreToolUse" }, lastActivityAt: at(1),
};
const asking: SessionRecord = {
  id: "s-ask", provider: "tmux", hostId: "h2", remoteSessionId: "ask", displayName: "deploy", cwd: "/srv/ops",
  agentType: "claude", runtimeState: "waiting", attentionType: "permission", pendingTool: "Bash(git push)",
  hookState: { paneId: "%3", state: "waiting_permission", seq: 2, event: "PermissionRequest" }, lastActivityAt: at(2),
};
const idle: SessionRecord = {
  id: "s-idle", provider: "tmux", hostId: "h2", remoteSessionId: "idle", displayName: "notes", cwd: "/srv/notes",
  agentType: "claude", runtimeState: "idle", hookState: { paneId: "%4", state: "idle", seq: 1, event: "SessionStart" }, lastActivityAt: at(30),
};
const hosts: HostSnapshot[] = [
  { host: hostRecord("h1", "host-a"), runtimeState: "online", sessions: [done, working] },
  { host: hostRecord("h2", "host-b"), runtimeState: "online", sessions: [asking, idle] },
];

type HubProps = React.ComponentProps<typeof SessionHub>;
function hub(overrides: Partial<HubProps> = {}): React.JSX.Element {
  return (
    <SessionHub
      hosts={hosts} language="zh-CN"
      projects={{ directories: [], expanded: [] }}
      onSelectSession={vi.fn()} onMoveHost={vi.fn()} onDeleteSession={vi.fn()} onMoveSession={vi.fn()}
      onSyncHost={vi.fn()} onConnectHost={vi.fn()}
      onNewSession={vi.fn()} onSearch={vi.fn()} onOpenTasks={vi.fn()} onOpenAutomation={vi.fn()} onOpenPhone={vi.fn()}
      onOpenSettings={vi.fn()} onToggleBoard={vi.fn()}
      {...overrides}
    />
  );
}

const view = (): HTMLElement => screen.getByRole("region", { name: "收件箱" });
const shelf = (name: string): HTMLElement => within(view()).getByRole("group", { name });
const row = (title: string): HTMLElement => [...view().querySelectorAll<HTMLElement>(".activity-row")]
  .find((element) => element.querySelector(".activity-row__title")?.textContent === title)!;
const titles = (container: HTMLElement = view()): string[] =>
  [...container.querySelectorAll(".activity-row__title")].map((element) => element.textContent ?? "");
const openView = (): void => {
  fireEvent.click(screen.getByRole("button", { name: /^查看收件箱/u }));
};

const stored = new Map<string, string>();
const invoke = vi.fn(async (_channel: string, _payload?: unknown): Promise<unknown> => undefined);
beforeEach(() => {
  stored.clear();
  // fix-login was seen working before: its finished turn is news.
  stored.set(ACTIVITY_STORAGE_KEY, JSON.stringify({ marks: { reads: { "session:s-done": "", "session:s-work": "", "session:s-ask": "", "session:s-idle": "" } } }));
  vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) });
  Object.defineProperty(window, "moshi", { configurable: true, value: { invoke } });
  invoke.mockReset();
  invoke.mockImplementation(async () => undefined);
  resetActivityStoreForTests();
  resetActivityPreviewsForTests();
});
afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the inbox", () => {
  it("counts a daily chat approval until it is handled and opens its own conversation", () => {
    const onOpenDailyChat = vi.fn();
    const onOpenProjectChat = vi.fn();
    const onAttentionCount = vi.fn();
    const props = {
      hosts: [],
      onOpenDailyChat,
      onAttentionCount,
      chats: { list: [], onSelect: onOpenProjectChat, onEnd: vi.fn(), onDelete: vi.fn() },
    };
    const { rerender } = render(hub({
      ...props,
      dailyChatNeeds: [{ id: "daily-1", title: "整理读书笔记", driver: "codex", updatedAt: at(1) }],
    }));
    expect(screen.getByRole("button", { name: "查看收件箱（1）" })).toBeInTheDocument();
    expect(onAttentionCount).toHaveBeenLastCalledWith(1);
    openView();
    const approval = within(view()).getByRole("button", { name: "整理读书笔记 · 等批准" });
    expect(approval.closest("[data-thread-key]")).toHaveAttribute("data-thread-key", "daily-chat:daily-1");
    fireEvent.click(approval);
    expect(onOpenDailyChat).toHaveBeenCalledWith("daily-1");
    expect(onOpenProjectChat).not.toHaveBeenCalled();
    expect(onAttentionCount).toHaveBeenLastCalledWith(1);

    rerender(hub(props));
    expect(within(view()).queryByRole("button", { name: /整理读书笔记/ })).toBeNull();
    expect(onAttentionCount).toHaveBeenLastCalledWith(0);
  });

  it("opens from the bell with Inbox, Working, and collapsed Settled shelves and closes from its bell or Esc", async () => {
    const onSelectSession = vi.fn();
    const onAttentionCount = vi.fn();
    render(hub({ onSelectSession, onAttentionCount, selectedSessionId: "s-work" }));
    // What waits, plus the finished turn not read yet.
    expect(onAttentionCount).toHaveBeenLastCalledWith(2);
    openView();
    expect(screen.queryByRole("region", { name: "项目" })).toBeNull();
    expect(within(view()).getAllByRole("group").map((group) => group.getAttribute("aria-label"))).toEqual(["收件箱", "工作中", "已归档"]);
    expect(titles()).toEqual(["deploy", "fix-login", "refactor"]);
    expect(titles(shelf("收件箱"))).toEqual(["deploy", "fix-login"]);
    expect(titles(shelf("工作中"))).toEqual(["refactor"]);
    expect(within(shelf("已归档")).getByRole("button", { expanded: false })).toBeInTheDocument();
    expect(titles(shelf("已归档"))).toEqual([]);
    expect(row("refactor").querySelector(".activity-row__main")).toHaveAttribute("aria-current", "true");
    expect(row("deploy")).toHaveTextContent("等批准：Bash(git push)");
    expect(row("fix-login")).toHaveClass("activity-row--unread");
    expect(row("fix-login")).toHaveTextContent("3 分钟");
    // The bell that closes it has the focus, so Esc goes straight back.
    const close = within(view()).getByRole("button", { name: "关闭收件箱（2）" });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "收件箱" })).toBeNull();
    expect(screen.getByRole("region", { name: "项目" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "查看收件箱（2）" })).toHaveFocus());
    openView();
    fireEvent.click(within(shelf("工作中")).getByRole("button", { expanded: true }));
    expect(titles()).toEqual(["deploy", "fix-login"]);
    fireEvent.click(within(shelf("工作中")).getByRole("button", { expanded: false }));
    expect(titles()).toEqual(["deploy", "fix-login", "refactor"]);
    fireEvent.click(within(view()).getByRole("button", { name: "关闭收件箱（2）" }));
    expect(screen.queryByRole("region", { name: "收件箱" })).toBeNull();
    expect(onSelectSession).not.toHaveBeenCalled();
  });

  it("leaves Esc to a terminal or field outside it", () => {
    render(hub());
    openView();
    const terminal = document.createElement("textarea");
    document.body.appendChild(terminal);
    terminal.focus();
    fireEvent.keyDown(terminal, { key: "Escape" });
    expect(view()).toBeInTheDocument();
    // With nothing focused, Esc goes back.
    terminal.blur();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "收件箱" })).toBeNull();
  });

  it("opens a thread's session and keeps it in the inbox until explicitly settled", () => {
    const onSelectSession = vi.fn();
    const onAcknowledgeSession = vi.fn();
    const onAttentionCount = vi.fn();
    const rendered = render(hub({ onSelectSession, onAcknowledgeSession, onAttentionCount }));
    openView();
    expect(onAttentionCount).toHaveBeenLastCalledWith(2);
    fireEvent.click(within(row("fix-login")).getByRole("button", { name: "fix-login · 已完成" }));
    expect(onSelectSession).toHaveBeenCalledWith(done);
    expect(onAcknowledgeSession).toHaveBeenCalledWith("s-done");
    rendered.rerender(hub({ onSelectSession, onAcknowledgeSession, onAttentionCount, selectedSessionId: "s-done" }));
    expect(row("fix-login")).not.toHaveClass("activity-row--unread");
    expect(row("fix-login").querySelector(".activity-row__main")).toHaveAttribute("aria-current", "true");
    expect(onAttentionCount).toHaveBeenLastCalledWith(1);
    expect(titles(shelf("收件箱"))).toEqual(["fix-login", "deploy"]);

    fireEvent.click(within(row("fix-login")).getByRole("button", { name: "归档: fix-login" }));
    expect(titles(shelf("收件箱"))).toEqual(["deploy"]);
    expect(titles()).toEqual(["deploy", "refactor"]);
    expect(within(view()).getByRole("status")).toHaveTextContent("已归档 1 条");

    fireEvent.click(within(shelf("已归档")).getByRole("button", { expanded: false }));
    expect(titles(shelf("已归档"))).toEqual(["fix-login", "notes"]);
    fireEvent.click(within(row("fix-login")).getByRole("button", { name: "移回收件箱: fix-login" }));
    expect(titles(shelf("收件箱"))).toEqual(["fix-login", "deploy"]);
    expect(titles(shelf("已归档"))).toEqual(["notes"]);
    expect(within(view()).getByRole("status")).toHaveTextContent("已移回收件箱");
    expect(onAttentionCount).toHaveBeenLastCalledWith(1);
  });

  it("pins the selected inbox thread to the top so reading it or newly finished tasks do not push it down", () => {
    const firstDone: SessionRecord = {
      id: "s-first", provider: "tmux", hostId: "h1", remoteSessionId: "first", displayName: "first-task", cwd: "/work/a",
      agentType: "claude", runtimeState: "idle", hookState: { paneId: "%11", state: "idle", seq: 2, event: "Stop" }, lastActivityAt: at(1),
    };
    const secondDone: SessionRecord = {
      id: "s-second", provider: "tmux", hostId: "h1", remoteSessionId: "second", displayName: "second-task", cwd: "/work/b",
      agentType: "claude", runtimeState: "idle", hookState: { paneId: "%12", state: "idle", seq: 2, event: "Stop" }, lastActivityAt: at(4),
    };
    const newlyFinished: SessionRecord = {
      id: "s-fresh", provider: "tmux", hostId: "h1", remoteSessionId: "fresh", displayName: "fresh-task", cwd: "/work/c",
      agentType: "codex", runtimeState: "idle", hookState: { paneId: "%13", state: "idle", seq: 3, event: "Stop" }, lastActivityAt: at(0),
    };
    stored.set(ACTIVITY_STORAGE_KEY, JSON.stringify({
      marks: { reads: { "session:s-first": "", "session:s-second": "", "session:s-fresh": "" } },
    }));
    resetActivityStoreForTests();

    const baseHosts: HostSnapshot[] = [{ ...hosts[0], sessions: [firstDone, secondDone] }];
    const rendered = render(hub({ hosts: baseHosts }));
    openView();
    expect(titles(shelf("收件箱"))).toEqual(["first-task", "second-task"]);

    // Selecting the first unread task marks it read, yet keeps it pinned above the remaining unread task.
    fireEvent.click(within(row("first-task")).getByRole("button", { name: "first-task · 已完成" }));
    rendered.rerender(hub({ hosts: baseHosts, selectedSessionId: "s-first" }));
    expect(row("first-task")).not.toHaveClass("activity-row--unread");
    expect(titles(shelf("收件箱"))).toEqual(["first-task", "second-task"]);

    // When a brand-new task finishes (newer & unread), it lands below the selected task instead of pushing it down.
    const updatedHosts: HostSnapshot[] = [{ ...hosts[0], sessions: [firstDone, secondDone, newlyFinished] }];
    rendered.rerender(hub({ hosts: updatedHosts, selectedSessionId: "s-first" }));
    expect(titles(shelf("收件箱"))).toEqual(["first-task", "fresh-task", "second-task"]);

    // Switching selection to another task pins the newly selected task at the top and restores the old one's normal order.
    const list = view().querySelector<HTMLDivElement>(".activity-panel__list")!;
    list.scrollTop = 240;
    // Background updates while the same task stays selected must not hijack scroll position.
    const anotherFresh: SessionRecord = {
      ...newlyFinished, id: "s-fresh-2", remoteSessionId: "fresh-2", displayName: "fresh-task-2",
    };
    rendered.rerender(hub({ hosts: [{ ...hosts[0], sessions: [firstDone, secondDone, newlyFinished, anotherFresh] }], selectedSessionId: "s-first" }));
    expect(list.scrollTop).toBe(240);

    fireEvent.click(within(row("second-task")).getByRole("button", { name: "second-task · 已完成" }));
    rendered.rerender(hub({ hosts: updatedHosts, selectedSessionId: "s-second" }));
    expect(titles(shelf("收件箱"))).toEqual(["second-task", "fresh-task", "first-task"]);
    expect(list.scrollTop).toBe(0);
  });

  it("settles read threads from the inbox header and shows Inbox Zero when none remain", () => {
    render(hub({ hosts: [{ ...hosts[0], sessions: [done, working] }] }));
    openView();
    expect(within(shelf("收件箱")).queryByRole("button", { name: "归档已读" })).toBeNull();
    fireEvent.click(within(row("fix-login")).getByRole("button", { name: "标为已读: fix-login" }));
    fireEvent.click(within(shelf("收件箱")).getByRole("button", { name: "归档已读" }));
    expect(within(shelf("收件箱")).getByText("收件箱已清空")).toBeInTheDocument();
    expect(titles()).toEqual(["refactor"]);
    expect(within(view()).getByRole("status")).toHaveTextContent("已归档 1 条");
  });

  it("automatically settles a completed thread after 24 hours of read inactivity", () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const minute = 60_000;
    render(hub());
    openView();
    fireEvent.click(within(row("fix-login")).getByRole("button", { name: "标为已读: fix-login" }));
    act(() => {
      vi.setSystemTime(startedAt + (24 * 60 - 2) * minute);
      vi.advanceTimersByTime(minute);
    });
    expect(titles(shelf("收件箱"))).toEqual(["deploy", "fix-login"]);

    act(() => vi.advanceTimersByTime(minute));
    expect(titles(shelf("收件箱"))).toEqual(["deploy"]);
    fireEvent.click(within(shelf("已归档")).getByRole("button", { expanded: false }));
    expect(titles(shelf("已归档"))).toEqual(["fix-login", "notes"]);
  });

  it("filters with ⌘F while the feed has focus, and leaves ⌘F to a focused terminal", () => {
    render(hub());
    openView();
    const deploy = within(row("deploy")).getByRole("button", { name: /^deploy/u });
    deploy.focus();
    fireEvent.keyDown(deploy, { key: "f", metaKey: true });
    const filter = within(view()).getByRole("searchbox", { name: "筛选" });
    expect(filter).toHaveFocus();
    fireEvent.change(filter, { target: { value: "example-repo" } });
    expect(titles()).toEqual(["refactor"]);
    fireEvent.change(filter, { target: { value: "notes" } });
    expect(within(shelf("已归档")).getByRole("button", { expanded: true })).toBeInTheDocument();
    expect(titles(shelf("已归档"))).toEqual(["notes"]);
    fireEvent.change(filter, { target: { value: "zzz" } });
    expect(within(view()).getByText("没有符合筛选的条目")).toBeInTheDocument();
    // Esc in the filter closes the filter, not the view.
    fireEvent.keyDown(filter, { key: "Escape" });
    expect(within(view()).queryByRole("searchbox")).toBeNull();
    expect(titles()).toEqual(["deploy", "fix-login", "refactor"]);

    const terminal = document.createElement("textarea");
    document.body.appendChild(terminal);
    terminal.focus();
    const find = vi.fn();
    terminal.addEventListener("keydown", find);
    fireEvent.keyDown(terminal, { key: "f", metaKey: true });
    expect(find).toHaveBeenCalled();
    expect(within(view()).queryByRole("searchbox")).toBeNull();
  });

  it("steps through the rows with the arrows, from the filter too", () => {
    render(hub());
    openView();
    const main = (title: string): HTMLElement => within(row(title)).getByRole("button", { name: new RegExp(`^${title}`, "u") });
    fireEvent.keyDown(within(view()).getByRole("button", { name: /^关闭收件箱/u }), { key: "ArrowDown" });
    expect(main("deploy")).toHaveFocus();
    fireEvent.keyDown(main("deploy"), { key: "ArrowDown" });
    expect(main("fix-login")).toHaveFocus();
    fireEvent.keyDown(main("fix-login"), { key: "ArrowDown" });
    expect(main("refactor")).toHaveFocus();
    fireEvent.keyDown(main("refactor"), { key: "ArrowUp" });
    expect(main("fix-login")).toHaveFocus();
    fireEvent.keyDown(main("fix-login"), { key: "f", metaKey: true });
    fireEvent.keyDown(within(view()).getByRole("searchbox", { name: "筛选" }), { key: "ArrowDown" });
    expect(main("deploy")).toHaveFocus();
  });

  it("marks a thread unread from its menu and read from its mark", () => {
    const onAttentionCount = vi.fn();
    render(hub({ onAttentionCount }));
    openView();
    fireEvent.click(within(shelf("已归档")).getByRole("button", { expanded: false }));
    fireEvent.contextMenu(within(row("notes")).getByRole("button", { name: /^notes/u }));
    const menu = screen.getByRole("menu", { name: "收件箱操作" });
    expect(within(menu).queryByRole("menuitem", { name: "移回收件箱" })).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "标为未读" }));
    expect(screen.queryByRole("menu", { name: "收件箱操作" })).toBeNull();
    expect(row("notes")).toHaveClass("activity-row--unread");
    expect(onAttentionCount).toHaveBeenLastCalledWith(3);
    fireEvent.click(within(row("notes")).getByRole("button", { name: "标为已读: notes" }));
    expect(row("notes")).not.toHaveClass("activity-row--unread");
    expect(onAttentionCount).toHaveBeenLastCalledWith(2);
  });

  it("keeps a thread marked unread by hand unread while it is the open one", () => {
    const onAttentionCount = vi.fn();
    render(hub({ selectedSessionId: "s-idle", onAttentionCount }));
    openView();
    fireEvent.click(within(shelf("已归档")).getByRole("button", { expanded: false }));
    expect(row("notes")).not.toHaveClass("activity-row--unread");
    fireEvent.contextMenu(within(row("notes")).getByRole("button", { name: /^notes/u }));
    fireEvent.click(within(screen.getByRole("menu", { name: "收件箱操作" })).getByRole("menuitem", { name: "标为未读" }));
    expect(row("notes")).toHaveClass("activity-row--unread");
    expect(onAttentionCount).toHaveBeenLastCalledWith(3);
    // Opening it again reads it.
    fireEvent.click(within(row("notes")).getByRole("button", { name: /^notes/u }));
    expect(row("notes")).not.toHaveClass("activity-row--unread");
  });

  it("settles all completed threads and keeps approvals visible when filtering by machine", () => {
    render(hub());
    openView();
    fireEvent.click(within(view()).getByRole("button", { name: "收件箱选项" }));
    let options = screen.getByRole("menu", { name: "收件箱选项" });
    expect(within(options).getByRole("menuitem", { name: "归档已读" })).toBeDisabled();
    fireEvent.click(within(options).getByRole("menuitem", { name: "归档全部已完成（1）" }));
    expect(titles()).toEqual(["deploy", "refactor"]);
    expect(within(view()).getByRole("status")).toHaveTextContent("已归档 1 条");

    fireEvent.click(within(shelf("已归档")).getByRole("button", { expanded: false }));
    expect(titles(shelf("已归档"))).toEqual(["fix-login", "notes"]);

    fireEvent.click(within(view()).getByRole("button", { name: "收件箱选项" }));
    options = screen.getByRole("menu", { name: "收件箱选项" });
    fireEvent.click(within(options).getByRole("menuitemcheckbox", { name: "host-b" }));
    expect(within(options).getByRole("menuitemcheckbox", { name: "全部机器" })).toHaveAttribute("aria-checked", "false");
    // notes (host-b) goes; deploy (host-b) asks for approval and stays.
    expect(titles()).toEqual(["deploy", "refactor", "fix-login"]);
    fireEvent.click(within(options).getByRole("menuitemcheckbox", { name: "全部机器" }));
    expect(titles()).toEqual(["deploy", "refactor", "fix-login", "notes"]);
  });

  it("previews the Agent's latest reply on hover, read once per turn", async () => {
    invoke.mockImplementation(async (channel: string) => channel === activityChannels.preview ? { available: true, text: "All tests pass now." } : undefined);
    render(hub());
    openView();
    fireEvent.pointerEnter(row("fix-login"));
    const card = await screen.findByRole("tooltip", {}, { timeout: 2_000 });
    expect(card).toHaveTextContent("Claude Code");
    expect(card).toHaveTextContent("/work/moshihub · host-a");
    await waitFor(() => expect(card).toHaveTextContent("All tests pass now."));
    expect(invoke).toHaveBeenCalledWith(activityChannels.preview, { hostId: "h1", sessionId: "s-done" });
    fireEvent.pointerLeave(row("fix-login"));
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.pointerEnter(row("fix-login"));
    await screen.findByRole("tooltip", {}, { timeout: 2_000 });
    expect(invoke.mock.calls.filter(([channel]) => channel === activityChannels.preview)).toHaveLength(1);
    await act(async () => undefined);
  });
});


describe("hookless Agent activity", () => {
  it.each([
    ["zh-CN", "查看收件箱", "收件箱", "已归档", "状态未知", "这个 Agent 不向 Moshi 报告状态。"],
    ["en", "Open inbox", "Inbox", "Settled", "Status unknown", "This Agent does not report its state to Moshi."],
  ] as const)("shows unknown threads in Settled with hover details in %s", async (language, open, region, settled, label, explanation) => {
    const onAttentionCount = vi.fn();
    const hookless = { ...asking, agentType: "opencode", displayName: "hookless" };
    render(hub({ language, hosts: [{ ...hosts[1], sessions: [hookless] }], onAttentionCount, unreadCompletedSessionIds: new Set([hookless.id]) }));
    expect(onAttentionCount).toHaveBeenLastCalledWith(0);
    fireEvent.click(screen.getByRole("button", { name: open }));
    const panel = screen.getByRole("region", { name: region });
    const group = within(panel).getByRole("group", { name: settled });
    fireEvent.click(within(group).getByRole("button", { expanded: false }));
    const item = within(group).getByRole("listitem");
    expect(item).toHaveTextContent("hookless");
    fireEvent.pointerEnter(item);
    const card = await screen.findByRole("tooltip", {}, { timeout: 2_000 });
    expect(card).toHaveTextContent(label);
    expect(card).toHaveTextContent(explanation);
    expect(card).not.toHaveTextContent("Bash(git push)");
  });
});

describe("T3 Code semantic status styling and 1-click Review Diff", () => {
  it("applies distinct semantic classes for approval, plan/question/choice, failed, working, and read vs unread done", () => {
    const planSession: SessionRecord = {
      id: "s-plan", provider: "tmux", hostId: "h1", remoteSessionId: "plan", displayName: "plan-api", cwd: "/work/api",
      agentType: "claude", runtimeState: "waiting", attentionType: "plan", lastActivityAt: at(4),
    };
    const questionSession: SessionRecord = {
      id: "s-question", provider: "tmux", hostId: "h1", remoteSessionId: "q", displayName: "ask-db", cwd: "/work/db",
      agentType: "claude", runtimeState: "waiting", attentionType: "question", lastActivityAt: at(5),
    };
    const choiceSession: SessionRecord = {
      id: "s-choice", provider: "tmux", hostId: "h1", remoteSessionId: "choice", displayName: "pick-ui", cwd: "/work/ui",
      agentType: "claude", runtimeState: "waiting", attentionType: "choice" as SessionRecord["attentionType"], lastActivityAt: at(6),
    };
    const failedSession: SessionRecord = {
      id: "s-fail", provider: "tmux", hostId: "h1", remoteSessionId: "fail", displayName: "build-broken", cwd: "/work/web",
      agentType: "codex", runtimeState: "failed", lastActivityAt: at(2),
    };
    const doneReadSession: SessionRecord = {
      id: "s-done-read", provider: "tmux", hostId: "h1", remoteSessionId: "done-read", displayName: "old-task", cwd: "/work/old",
      agentType: "claude", runtimeState: "idle", hookState: { paneId: "%9", state: "idle", seq: 2, event: "Stop" }, lastActivityAt: at(20),
    };
    const semanticHosts: HostSnapshot[] = [
      { ...hosts[0], sessions: [planSession, questionSession, choiceSession, failedSession, working, done, doneReadSession] },
      hosts[1],
    ];
    const threads = buildActivityThreads({
      hosts: semanticHosts,
      botRows: [],
      unreadCompleted: new Set([done.id]),
      marks: noActivityMarks,
      language: "zh-CN",
    });

    render(
      <ActivityPanel
        language="zh-CN"
        threads={threads}
        prefs={{ unreadOnly: false, hosts: null, collapsed: [] }}
        hosts={semanticHosts}
        attention={5}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
      />,
    );

    expect(titles(shelf("收件箱"))).toEqual(["deploy", "plan-api", "ask-db", "pick-ui", "build-broken", "fix-login", "old-task"]);
    expect(titles(shelf("工作中"))).toEqual(["refactor"]);
    expect(titles(shelf("已归档"))).toEqual(["notes"]);

    // Approval row & status dot
    expect(row("deploy")).toHaveClass("activity-row--waiting", "activity-row--approval");
    expect(row("deploy").querySelector(".activity-status")).toHaveClass("activity-status--waiting", "activity-status--approval");
    expect(row("deploy").querySelector(".activity-row__detail")).toHaveClass("activity-row__detail--approval");

    // Plan / Question / Choice rows are visually distinct violet prompts (not approval)
    for (const [title, kind] of [["plan-api", "plan"], ["ask-db", "question"], ["pick-ui", "choice"]] as const) {
      expect(row(title)).toHaveClass("activity-row--waiting", "activity-row--prompt", `activity-row--${kind}`);
      expect(row(title)).not.toHaveClass("activity-row--approval");
      expect(row(title).querySelector(".activity-status")).toHaveClass("activity-status--waiting", "activity-status--prompt", `activity-status--${kind}`);
      expect(row(title).querySelector(".activity-row__detail")).toHaveClass("activity-row__detail--prompt");
    }

    // Failed row & dot
    expect(row("build-broken")).toHaveClass("activity-row--failed");
    expect(row("build-broken").querySelector(".activity-status")).toHaveClass("activity-status--failed");
    expect(row("build-broken").querySelector(".activity-row__detail")).toHaveClass("activity-row__detail--failed");

    // Working row & sky-blue spinner
    expect(row("refactor")).toHaveClass("activity-row--working");
    expect(row("refactor").querySelector(".activity-status")).toHaveClass("activity-status--working");
    expect(within(row("refactor")).getByRole("button", { name: "refactor · 工作中" })).toBeInTheDocument();

    // Done unread vs done read
    expect(row("fix-login")).toHaveClass("activity-row--done", "activity-row--unread");
    expect(row("fix-login").querySelector(".activity-status")).toHaveClass("activity-status--done", "activity-status--done-unread");
    expect(row("fix-login").querySelector(".activity-row__detail")).toBeNull();
    expect(within(row("fix-login")).getByRole("button", { name: "fix-login · 已完成" })).toBeInTheDocument();
    expect(row("old-task")).toHaveClass("activity-row--done", "activity-row--read");
    expect(row("old-task")).not.toHaveClass("activity-row--unread");
    expect(row("old-task").querySelector(".activity-status")).toHaveClass("activity-status--done", "activity-status--done-read");
  });

  it("invokes onReviewSessionDiff directly on clicking '审工作区 Diff', marks the thread read, and stops row click propagation", () => {
    const onOpenSession = vi.fn();
    const onReviewSessionDiff = vi.fn();
    const onAcknowledgeSession = vi.fn();
    const threads = buildActivityThreads({
      hosts,
      botRows: [],
      unreadCompleted: new Set([done.id]),
      marks: noActivityMarks,
      language: "zh-CN",
    });

    render(
      <ActivityPanel
        language="zh-CN"
        threads={threads}
        prefs={{ unreadOnly: false, hosts: null, collapsed: [] }}
        hosts={hosts}
        attention={2}
        onClose={vi.fn()}
        onOpenSession={onOpenSession}
        onReviewSessionDiff={onReviewSessionDiff}
        onAcknowledgeSession={onAcknowledgeSession}
      />,
    );

    // Shown on done/working/waiting rows with a known directory; omitted on idle rows
    const diffBtn = within(row("fix-login")).getByRole("button", { name: "审工作区 Diff: fix-login" });
    expect(diffBtn).toHaveTextContent("审工作区 Diff");
    expect(within(row("deploy")).getByRole("button", { name: "审工作区 Diff: deploy" })).toBeInTheDocument();
    expect(within(row("refactor")).getByRole("button", { name: "审工作区 Diff: refactor" })).toBeInTheDocument();
    expect(within(row("notes")).queryByRole("button", { name: /^审工作区 Diff/u })).toBeNull();

    fireEvent.click(diffBtn);
    expect(onReviewSessionDiff).toHaveBeenCalledTimes(1);
    expect(onReviewSessionDiff).toHaveBeenCalledWith(done);
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(onAcknowledgeSession).toHaveBeenCalledWith("s-done");
  });

  it("receives review diff handler through ActivityReviewDiffContext when mounted inside SessionHub and marks unread thread read", () => {
    const onSelectSession = vi.fn();
    const onReviewSessionDiff = vi.fn();
    const onAcknowledgeSession = vi.fn();
    render(
      <ActivityReviewDiffContext.Provider value={onReviewSessionDiff}>
        {hub({ onSelectSession, onAcknowledgeSession })}
      </ActivityReviewDiffContext.Provider>,
    );
    openView();
    expect(row("fix-login")).toHaveClass("activity-row--unread");
    fireEvent.click(within(row("fix-login")).getByRole("button", { name: "审工作区 Diff: fix-login" }));
    expect(onReviewSessionDiff).toHaveBeenCalledWith(done);
    expect(onSelectSession).not.toHaveBeenCalled();
    expect(onAcknowledgeSession).toHaveBeenCalledWith("s-done");
    expect(row("fix-login")).not.toHaveClass("activity-row--unread");
  });
});

describe("card view and unified rightmost settings menu", () => {
  it("places the merged settings sliders button at the far right of the inbox header", () => {
    render(hub());
    openView();
    const header = view().querySelector(".activity-panel__header")!;
    const buttons = [...header.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"));
    expect(buttons).toEqual(["筛选", "关闭收件箱（2）", "收件箱选项"]);
  });

  it("uses searchable sidebar titles in compact rows, hover previews and semantic cards", async () => {
    const native = "Explain relay or node discovery feature";
    const aiTitle = "核查 iOS 多设备中继直连功能";
    invoke.mockImplementation(async (channel, payload) => {
      if (channel !== activityChannels.preview || (payload as { sessionId: string }).sessionId !== done.id) return undefined;
      return { available: true, title: aiTitle, text: "Relay verified", summary: "Relay verified" };
    });
    render(hub({
      sessionTitlesById: new Map([[done.id, `  ${native}  `], ["chat:review", "Custom chat title"]]),
      chats: {
        list: [{ id: "review", hostId: "h1", title: "Raw chat", cwd: "/work", agent: "codex", status: "waiting", createdAt: at(1) }],
        onSelect: vi.fn(), onEnd: vi.fn(), onDelete: vi.fn(),
      },
    }));
    openView();
    expect(row(native)).not.toHaveClass("activity-row--card");
    expect(row(native)).not.toHaveTextContent("fix-login");
    expect(titles()).toContain("Custom chat title");
    fireEvent.click(within(view()).getByRole("button", { name: "筛选" }));
    const filter = within(view()).getByRole("searchbox", { name: "筛选" });
    fireEvent.change(filter, { target: { value: "NODE DISCOVERY" } });
    expect(titles()).toEqual([native]);
    fireEvent.change(filter, { target: { value: "custom chat" } });
    expect(titles()).toEqual(["Custom chat title"]);
    fireEvent.keyDown(filter, { key: "Escape" });

    fireEvent.pointerEnter(row(native));
    const tooltip = await screen.findByRole("tooltip", {}, { timeout: 2_000 });
    await waitFor(() => expect(tooltip).toHaveTextContent("Relay verified"));
    expect(tooltip.querySelector(".activity-hover__title")).toHaveTextContent(native);
    fireEvent.pointerLeave(row(native));

    fireEvent.click(within(view()).getByRole("button", { name: "收件箱选项" }));
    const options = screen.getByRole("menu", { name: "收件箱选项" });
    fireEvent.click(within(options).getByRole("button", { name: "详情卡片" }));
    await waitFor(() => expect(row(native)).toHaveTextContent("Relay verified"));
    expect(row(native).querySelector(".activity-card__raw-id")).toHaveTextContent("fix-login");
    expect(row(native)).not.toHaveTextContent(aiTitle);
    expect(row("Custom chat title")).toHaveTextContent("Raw chat");
    fireEvent.click(within(options).getByRole("button", { name: /卡片显示字段/u }));
    fireEvent.click(within(options).getByRole("menuitemcheckbox", { name: "语义任务标题" }));
    expect(titles()).toContain("fix-login");
    expect(titles()).toContain("Raw chat");
  });

  it("switches to vertical card mode, renders semantic title/summary/model/progress, and toggles card fields", async () => {
    invoke.mockImplementation(async (channel: string, payload?: unknown) => {
      if (channel !== activityChannels.preview) return undefined;
      const { sessionId } = payload as { sessionId: string };
      if (sessionId === "s-done") {
        return {
          available: true,
          title: "修复登录态过期与重试逻辑",
          summary: "已完成 token 刷新与 14 个单测验证。",
          text: "已完成 token 刷新与 14 个单测验证。",
          model: "claude-sonnet-4-6-20260101",
          progress: "3/3",
        };
      }
      return { available: false, reason: "no transcript" };
    });

    render(hub());
    openView();

    // Open merged settings menu at far right and switch to card view
    fireEvent.click(within(view()).getByRole("button", { name: "收件箱选项" }));
    const options = screen.getByRole("menu", { name: "收件箱选项" });
    fireEvent.click(within(options).getByRole("button", { name: "详情卡片" }));

    await waitFor(() => {
      expect(row("修复登录态过期与重试逻辑")).toBeTruthy();
    });
    const card = row("修复登录态过期与重试逻辑");
    expect(card).toHaveClass("activity-row--card");
    expect(card).toHaveTextContent("fix-login");
    expect(card).toHaveTextContent("已完成 token 刷新与 14 个单测验证。");
    expect(card).toHaveTextContent("Claude Code · Sonnet 4.6");
    expect(card).toHaveTextContent("moshihub");
    expect(card).toHaveTextContent("host-a");
    expect(card).toHaveTextContent("3/3");

    // Expand card display fields accordion and toggle off machine & summary
    fireEvent.click(within(options).getByRole("button", { name: /卡片显示字段/u }));
    fireEvent.click(within(options).getByRole("menuitemcheckbox", { name: "所属机器" }));
    expect(card).not.toHaveTextContent("host-a");
    fireEvent.click(within(options).getByRole("menuitemcheckbox", { name: "摘要与当前进度" }));
    expect(card).not.toHaveTextContent("已完成 token 刷新与 14 个单测验证。");
    fireEvent.click(within(options).getByRole("menuitemcheckbox", { name: "语义任务标题" }));
    expect(row("fix-login")).toBeTruthy();

    // Reset fields back to default
    fireEvent.click(within(options).getByRole("button", { name: "恢复默认" }));
    expect(row("修复登录态过期与重试逻辑")).toHaveTextContent("host-a");
    expect(row("修复登录态过期与重试逻辑")).toHaveTextContent("已完成 token 刷新与 14 个单测验证。");
  });

  it("toggles AI summary from the unified settings menu and opens model settings when unconfigured", async () => {
    const onOpenSettings = vi.fn();
    let aiEnabled = false;
    invoke.mockImplementation(async (channel: string, payload?: unknown) => {
      if (channel === activityChannels.aiSummarySettingsGet) {
        return {
          settings: { enabled: aiEnabled, provider: "deepseek", models: { deepseek: "deepseek-chat", openai: "", custom: "" } },
          resolved: { ready: true, provider: "deepseek", providerLabel: "DeepSeek", model: "deepseek-chat" },
          availableProviders: { deepseek: true, openai: false, custom: false },
        };
      }
      if (channel === activityChannels.aiSummarySettingsSave) {
        const next = payload as { enabled: boolean; provider: "deepseek"; models: { deepseek: string; openai: string; custom: string } };
        aiEnabled = next.enabled;
        return {
          settings: next,
          resolved: { ready: true, provider: "deepseek", providerLabel: "DeepSeek", model: "deepseek-chat" },
          availableProviders: { deepseek: true, openai: false, custom: false },
        };
      }
      if (channel === activityChannels.preview) {
        const req = payload as { sessionId: string; useAiSummary?: boolean };
        if (req.sessionId === "s-done") {
          return req.useAiSummary
            ? {
                available: true,
                title: "模型总结：登录态刷新修复",
                summary: "AI 归纳：已完成刷新链路与 14 项单测，可合入。",
                text: "raw reply",
                model: "claude-sonnet-4-6-20260101",
                summarySource: "llm",
              }
            : {
                available: true,
                title: "规则标题",
                summary: "规则摘要",
                text: "raw reply",
              };
        }
        return { available: false, reason: "no transcript" };
      }
      return undefined;
    });

    render(hub({ onOpenSettings }));
    openView();
    fireEvent.click(within(view()).getByRole("button", { name: "收件箱选项" }));
    const options = screen.getByRole("menu", { name: "收件箱选项" });
    fireEvent.click(within(options).getByRole("button", { name: "详情卡片" }));

    await waitFor(() => expect(within(options).getByText(/DeepSeek · deepseek-chat/u)).toBeInTheDocument());
    fireEvent.click(within(options).getByRole("menuitemcheckbox", { name: "智能摘要" }));

    await waitFor(() => expect(row("模型总结：登录态刷新修复")).toBeTruthy());
    expect(row("模型总结：登录态刷新修复")).toHaveTextContent("AI 归纳：已完成刷新链路与 14 项单测，可合入。");
    expect(row("模型总结：登录态刷新修复")).toHaveTextContent("AI");

    fireEvent.click(within(options).getByRole("button", { name: /更改/u }));
    expect(onOpenSettings).toHaveBeenCalledWith("models");

    // Working and waiting sessions must never send useAiSummary: true to main.
    const previewCalls = invoke.mock.calls
      .filter(([channel]) => channel === activityChannels.preview)
      .map(([, payload]) => payload as { sessionId: string; useAiSummary?: boolean });
    expect(previewCalls.some((call) => call.sessionId === "s-done" && call.useAiSummary === true)).toBe(true);
    expect(previewCalls.some((call) => (call.sessionId === "s-work" || call.sessionId === "s-ask") && call.useAiSummary === true)).toBe(false);
  });

  it("waits for initial AI summary settings on cold open so card mode does not trigger a non-AI waterfall first", async () => {
    let resolveSettings!: (value: unknown) => void;
    invoke.mockImplementation((channel: string, payload?: unknown) => {
      if (channel === activityChannels.aiSummarySettingsGet) {
        return new Promise((resolve) => { resolveSettings = resolve; });
      }
      if (channel === activityChannels.preview) {
        const req = payload as { sessionId: string; useAiSummary?: boolean };
        return Promise.resolve(req.sessionId === "s-done"
          ? { available: true, title: "冷启动 AI 标题", summary: "冷启动 AI 摘要", text: "raw", summarySource: "llm" }
          : { available: false, reason: "no transcript" });
      }
      return Promise.resolve(undefined);
    });

    const threads = buildActivityThreads({
      hosts, botRows: [], unreadCompleted: new Set(["s-done"]), marks: noActivityMarks, language: "zh-CN",
    });
    render(
      <ActivityPanel
        language="zh-CN"
        threads={threads}
        prefs={{ unreadOnly: false, hosts: null, collapsed: [], viewMode: "card" }}
        hosts={hosts}
        attention={1}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
      />,
    );

    // Before aiSummarySettingsGet resolves, no preview IPC should have fired yet.
    expect(invoke.mock.calls.filter(([channel]) => channel === activityChannels.preview)).toHaveLength(0);

    resolveSettings({
      settings: { enabled: true, provider: "deepseek", models: { deepseek: "deepseek-chat", openai: "", custom: "" } },
      resolved: { ready: true, provider: "deepseek", providerLabel: "DeepSeek", model: "deepseek-chat" },
      availableProviders: { deepseek: true, openai: false, custom: false },
    });

    await waitFor(() => expect(row("冷启动 AI 标题")).toBeTruthy());
    const donePreviewCalls = invoke.mock.calls
      .filter(([channel, payload]) => channel === activityChannels.preview && (payload as { sessionId?: string })?.sessionId === "s-done")
      .map(([, payload]) => payload as { useAiSummary?: boolean });
    expect(donePreviewCalls).toEqual([expect.objectContaining({ useAiSummary: true })]);
  });

  it("controls worktree branch display via the directory switch rather than the completion switch", () => {
    const wtSession: SessionRecord = {
      ...done,
      id: "s-wt",
      displayName: "wt-task",
      worktree: { repo: "/work/moshihub", path: "/work/moshihub-wt", branch: "feat/cards" },
    };
    const wtHosts: HostSnapshot[] = [{ ...hosts[0], sessions: [wtSession] }];
    const threads = buildActivityThreads({
      hosts: wtHosts,
      botRows: [],
      unreadCompleted: new Set(["s-wt"]),
      marks: noActivityMarks,
      language: "zh-CN",
    });

    const { rerender } = render(
      <ActivityPanel
        language="zh-CN"
        threads={threads}
        prefs={{ unreadOnly: false, hosts: null, collapsed: [], viewMode: "card", cardFields: { completion: false, directory: true } }}
        hosts={wtHosts}
        attention={1}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
      />,
    );
    expect(row("wt-task")).toHaveTextContent("feat/cards");

    rerender(
      <ActivityPanel
        language="zh-CN"
        threads={threads}
        prefs={{ unreadOnly: false, hosts: null, collapsed: [], viewMode: "card", cardFields: { completion: true, directory: false } }}
        hosts={wtHosts}
        attention={1}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
      />,
    );
    expect(row("wt-task")).not.toHaveTextContent("feat/cards");
  });
});
