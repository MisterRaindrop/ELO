// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotChangedEvent } from "../../../shared/bot-contracts";
import { botItemChannels } from "../../../shared/bot-items";
import type { HostSnapshot, SessionRecord } from "../../../shared/contracts";
import type { NeedsYouRow } from "../../../shared/needs-you";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { NeedsYouHoverCard, useBotNeedsYou } from "./NeedsYouBell";
import { SessionHub } from "./SessionHub";

const waiting: SessionRecord = { id: "s-ci", provider: "tmux", hostId: "h1", remoteSessionId: "ci", tmuxPane: "ci", displayName: "ci", cwd: "/work/ci", runtimeState: "waiting", attentionType: "question" };
const host: HostSnapshot = {
  host: { id: "h1", displayName: "host-a", address: "10.0.0.1", sshPort: 22, username: "me", authKind: "ssh-agent", preferredTransport: "mosh", createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z" },
  runtimeState: "online",
  sessions: [waiting],
};

const row = (overrides: Partial<NeedsYouRow>): NeedsYouRow => ({ key: "k", kind: "question", approval: false, title: "t", detail: "d", at: 0, botName: "小助手", conversationId: "c1", ...overrides });

function hub(
  botNeeds?: React.ComponentProps<typeof SessionHub>["botNeeds"],
  chats?: React.ComponentProps<typeof SessionHub>["chats"],
): React.JSX.Element {
  return (
    <SessionHub
      hosts={[host]} language="zh-CN"
      projects={{ directories: [], expanded: [] }}
      onSelectSession={vi.fn()} onMoveHost={vi.fn()} onDeleteSession={vi.fn()} onMoveSession={vi.fn()}
      onSyncHost={vi.fn()} onConnectHost={vi.fn()}
      onNewSession={vi.fn()} onSearch={vi.fn()} onOpenTasks={vi.fn()} onOpenAutomation={vi.fn()} onOpenPhone={vi.fn()}
      onOpenSettings={vi.fn()} onToggleBoard={vi.fn()}
      {...(botNeeds ? { botNeeds } : {})}
      chats={chats}
    />
  );
}

const stored = new Map<string, string>();
beforeEach(() => {
  stored.clear();
  vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the bell's Needs you, in the activity view", () => {
  it("separates completion notifications and other updates from real questions", () => {
    const done = { ...row({ key: "done", kind: "session", title: "pwd", detail: "已完成" }), status: "done" as const };
    const { container, rerender } = render(<div><NeedsYouHoverCard entries={[done]} language="zh-CN" /></div>);
    fireEvent.mouseEnter(container.firstElementChild!);
    expect(screen.getByRole("tooltip")).toHaveTextContent("1 项已完成");
    expect(screen.getByRole("tooltip")).not.toHaveTextContent(/问题|\?|等你处理/);
    expect(screen.getByRole("tooltip")).toHaveTextContent("✓");
    rerender(<div><NeedsYouHoverCard entries={[done, row({}), { ...row({ key: "bell" }), status: "idle" }]} language="en" /></div>);
    expect(screen.getByRole("tooltip")).toHaveTextContent("1 question · 1 completed · 1 update");
  });

  it("opens running chats normally and focuses prompts for waiting chats", () => {
    const onSelect = vi.fn();
    const onOpenPrompt = vi.fn();
    const working: StructuredChatSummary = {
      id: "working", title: "运行测试", hostId: "h1", cwd: "/work", agent: "codex", status: "working", createdAt: "",
    };
    const waiting: StructuredChatSummary = {
      ...working, id: "waiting", title: "需要确认", status: "waiting", prompt: { id: "p1", kind: "permission", title: "允许执行？" },
    };
    render(hub(undefined, { list: [working, waiting], onSelect, onOpenPrompt, onEnd: vi.fn(), onDelete: vi.fn() }));
    fireEvent.click(screen.getByRole("button", { name: "查看收件箱（2）" }));
    const panel = within(screen.getByRole("region", { name: "收件箱" }));
    fireEvent.click(within(panel.getByRole("group", { name: "工作中" })).getByRole("button", { name: /^运行测试/u }));
    fireEvent.click(within(panel.getByRole("group", { name: "收件箱" })).getByRole("button", { name: /^需要确认/u }));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(working);
    expect(onOpenPrompt).toHaveBeenCalledExactlyOnceWith(waiting);
  });

  it("counts Bots' asks with the sessions, approvals first, and opens the one picked", () => {
    const onOpen = vi.fn();
    const rows = [
      row({ key: "item:i1", kind: "item", title: "选部署方案", detail: "部署到哪里？", itemUid: "i1", itemNumber: 9, botId: "b1", lines: ["#9 选部署方案", "部署到哪里？：预发 / 生产"] }),
      row({ key: "approval:a1", kind: "approval", approval: true, title: "修复登录", detail: "git push" }),
    ];
    render(hub({ rows, onOpen }));
    fireEvent.click(screen.getByRole("button", { name: "查看收件箱（3）" }));
    const group = within(screen.getByRole("region", { name: "收件箱" })).getByRole("group", { name: "收件箱" });
    const items = within(group).getAllByRole("listitem");
    expect(items.map((item) => item.querySelector(".activity-row__title")?.textContent)).toEqual(["修复登录", "选部署方案", "ci"]);
    expect(within(items[0]).getByRole("button", { name: "修复登录 · 等批准 · git push" })).toBeInTheDocument();
    expect(within(items[1]).getByText("小助手")).toBeInTheDocument();
    fireEvent.click(within(items[1]).getByRole("button", { name: /^选部署方案/u }));
    expect(onOpen).toHaveBeenCalledWith(rows[0]);
    // The view stays, as Orca's Agents tab does, with the folders behind it.
    expect(screen.getByRole("region", { name: "收件箱" })).toBeInTheDocument();
  });

  it("lists every Bot ask with every approval on top, and the bell still names the first few on hover", async () => {
    const rows = Array.from({ length: 8 }, (_, index) => row({ key: `q${index}`, title: `问题 ${index}`, approval: index === 7, kind: index === 7 ? "approval" : "question", at: index }));
    render(hub({ rows, onOpen: vi.fn() }));
    const bell = screen.getByRole("button", { name: "查看收件箱（9）" });
    fireEvent.mouseEnter(bell.parentElement!);
    const card = await screen.findByRole("tooltip");
    expect(card).toHaveTextContent("9 件事等你处理");
    expect(card).toHaveTextContent("1 个批准 · 8 个问题");
    expect(card).toHaveTextContent("问题 7");
    expect(card).toHaveTextContent("还有 6 件");
    fireEvent.click(bell);
    const group = within(screen.getByRole("region", { name: "收件箱" })).getByRole("group", { name: "收件箱" });
    const titles = within(group).getAllByRole("listitem").map((item) => item.querySelector(".activity-row__title")?.textContent);
    // Nothing folds away: the approval leads, then the newest.
    expect(titles).toEqual(["问题 7", "问题 6", "问题 5", "问题 4", "问题 3", "问题 2", "问题 1", "问题 0", "ci"]);
  });

  it("shows sessions alone when the window has no Bot Core", () => {
    render(hub());
    expect(screen.getByRole("button", { name: "查看收件箱（1）" })).toBeInTheDocument();
  });
});

describe("useBotNeedsYou", () => {
  it("reads Core's rows once for every surface and follows Bot changes", async () => {
    const listeners = new Set<(event: BotChangedEvent) => void>();
    let rows = [row({ key: "a" })];
    const invoke = vi.fn(async (channel: string) => (channel === botItemChannels.needsYou ? rows : null));
    vi.stubGlobal("moshi", { invoke, onBotChanged: (listener: (event: BotChangedEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener); } });
    const first = renderHook(() => useBotNeedsYou());
    const second = renderHook(() => useBotNeedsYou());
    await waitFor(() => expect(first.result.current.map((entry) => entry.key)).toEqual(["a"]));
    expect(second.result.current).toBe(first.result.current);
    expect(invoke).toHaveBeenCalledTimes(1);
    rows = [row({ key: "a" }), row({ key: "b" })];
    act(() => listeners.forEach((listener) => listener({ conversationIds: [] })));
    await waitFor(() => expect(second.result.current).toHaveLength(2));
    first.unmount();
    second.unmount();
    expect(listeners.size).toBe(0);
  });

  it("reuses the previous rows reference when a Bot event republishes identical fields", async () => {
    const listeners = new Set<(event: BotChangedEvent) => void>();
    let rows = [row({ key: "same", lines: ["question"] })];
    const invoke = vi.fn(async (channel: string) => (channel === botItemChannels.needsYou ? rows : null));
    vi.stubGlobal("moshi", { invoke, onBotChanged: (listener: (event: BotChangedEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener); } });
    const renders = vi.fn();
    const hook = renderHook(() => {
      const value = useBotNeedsYou();
      renders();
      return value;
    });
    await waitFor(() => expect(hook.result.current).toHaveLength(1));
    const previous = hook.result.current;
    const rendersAfterLoad = renders.mock.calls.length;

    rows = [row({ key: "same", lines: ["question"] })];
    act(() => listeners.forEach((listener) => listener({ conversationIds: [] })));
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    expect(hook.result.current).toBe(previous);
    expect(renders).toHaveBeenCalledTimes(rendersAfterLoad);
    hook.unmount();
  });
});
