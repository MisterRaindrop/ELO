// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ipcChannels } from "../../../shared/contracts";
import type { StructuredChatPatch, StructuredChatSummary } from "../../../shared/structured-chat";
import { StructuredChatFeed, type StructuredChatBridge } from "./structured-chat-feed";
import { chatRowState, StructuredChatFeeds, terminalResumeCommand, useStructuredChats } from "./structured-chats";

const summary = (id: string, extra: Partial<StructuredChatSummary> = {}): StructuredChatSummary => ({
  id, hostId: "h", cwd: "/srv", agent: "claude", title: id, createdAt: "2026-11-20T00:00:00Z", status: "idle", ...extra,
});

function bridge(lists: StructuredChatSummary[][]) {
  let push: ((patch: StructuredChatPatch) => void) | undefined;
  let call = 0;
  const invoke = vi.fn(async (channel: string) => {
    if (channel === ipcChannels.structuredChatList) return lists[Math.min(call++, lists.length - 1)];
    if (channel === ipcChannels.structuredChatSnapshot) return { version: 0, snapshot: { agent: "claude", status: "idle", events: [], hasEarlier: false } };
    return undefined;
  });
  const value: StructuredChatBridge = {
    invoke: invoke as StructuredChatBridge["invoke"],
    onStructuredChat: (listener) => { push = listener; return () => { push = undefined; }; },
  };
  return { value, invoke, listening: () => !!push, push: (patch: StructuredChatPatch) => act(() => push?.(patch)) };
}

describe("the window's structured chats", () => {
  it("reads queued follow-ups after eviction without reopening a feed or trusting a starting placeholder", async () => {
    const ipc = bridge([[]]);
    const queuedMessages = [{ id: "q", text: "check tests", imageCount: 0, createdAt: "today" }];
    const invoke = vi.fn(async () => ({
      chatId: "a", version: 1, snapshot: { agent: "claude", status: "working", queuedMessages, events: [], hasEarlier: false },
    }));
    const feeds = new StructuredChatFeeds({ ...ipc.value, invoke: invoke as StructuredChatBridge["invoke"] });
    const chat = summary("a");
    const tab = feeds.feed(chat);
    expect(await feeds.queuedMessages("a")).toEqual(queuedMessages);
    expect(ipc.listening()).toBe(false);
    tab.subscribe(vi.fn());
    await Promise.resolve();
    expect(await feeds.queuedMessages("a")).toEqual(queuedMessages);
    expect(invoke).toHaveBeenCalledTimes(2);
    feeds.keep([]);
    const create = vi.spyOn(feeds, "feed");
    expect(await feeds.queuedMessages("a")).toEqual(queuedMessages);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke).toHaveBeenLastCalledWith(ipcChannels.structuredChatSnapshot, { chatId: "a" });
    expect(create).not.toHaveBeenCalled();
    expect(ipc.listening()).toBe(false);
  });

  it.each(["ack", "timeout", "dispose", "close", "reuse"])("releases a pending startup feed on %s without another tab change", async (outcome) => {
    vi.useFakeTimers();
    try {
      const ipc = bridge([[]]);
      const invoke = async () => ({ chatId: "a", version: 0, snapshot: { status: "starting", events: [] } });
      const feeds = new StructuredChatFeeds({ ...ipc.value, invoke: invoke as StructuredChatBridge["invoke"] });
      const settled = vi.fn();
      feeds.watchStartup(summary("a"), settled, "source");
      feeds.keep([]);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(ipc.listening()).toBe(true);
      if (outcome === "close") feeds.cancelStartup("a");
      if (outcome === "reuse") feeds.cancelHandoff("source");
      if (outcome === "dispose") feeds.dispose();
      if (outcome === "timeout") await vi.advanceTimersByTimeAsync(1);
      ipc.push({ chatId: "a", version: 1, head: { agent: "claude", status: "working", hasEarlier: false } });
      expect(settled).toHaveBeenCalledTimes(outcome === "ack" ? 1 : 0);
      expect(ipc.listening()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("shares one bridge listener across the sidebar, open tabs and independent feeds until the last disposal", async () => {
    const chats = Array.from({ length: 20 }, (_, i) => summary(String(i)));
    const ipc = bridge([chats]);
    const listen = vi.spyOn(ipc.value, "onStructuredChat");
    const { result, unmount } = renderHook(() => useStructuredChats(ipc.value));
    const feeds = new StructuredChatFeeds(ipc.value);
    const tabs = chats.map((chat) => feeds.feed(chat));
    for (const tab of tabs) tab.subscribe(vi.fn())(); // visited, now hidden
    const direct = new StructuredChatFeed("7", { bridge: ipc.value });
    direct.subscribe(vi.fn());
    await waitFor(() => expect(result.current.chats).toHaveLength(20));
    expect(listen).toHaveBeenCalledTimes(1);

    const head = { agent: "claude", status: "working", hasEarlier: false } as const;
    for (const chat of chats) {
      ipc.push({ chatId: chat.id, version: 1, head, upsert: [{ id: chat.id, kind: "assistant", text: chat.id }] });
    }
    expect(tabs.map((tab) => tab.getSnapshot().events.map((row) => row.id))).toEqual(chats.map(({ id }) => [id]));
    expect(result.current.chats.every((chat) => chat.status === "working")).toBe(true);
    expect(direct.getSnapshot().events).toEqual(tabs[7].getSnapshot().events);

    feeds.keep(["3"]);
    unmount();
    ipc.push({ chatId: "7", version: 2, head: { ...head, status: "idle" } });
    expect(direct.getSnapshot().status).toBe("idle");
    expect(tabs[7].getSnapshot().status).toBe("working");
    feeds.dispose();
    expect(ipc.listening()).toBe(true);
    direct.dispose();
    expect(ipc.listening()).toBe(false);
    feeds.feed(chats[0]).subscribe(vi.fn());
    expect(listen).toHaveBeenCalledTimes(2);
    feeds.dispose();
    expect(ipc.listening()).toBe(false);
  });

  it("follows the pushed status, reads the list again for a chat it does not know, and drops a deleted one", async () => {
    // What main lists each time it is asked: a, then b made, then a deleted, then b deleted.
    const ipc = bridge([[summary("a")], [summary("b"), summary("a")], [summary("b")], []]);
    const { result } = renderHook(() => useStructuredChats(ipc.value));
    await waitFor(() => expect(result.current.chats.map((chat) => chat.id)).toEqual(["a"]));
    ipc.push({ chatId: "a", version: 2, head: { agent: "claude", status: "working", hasEarlier: false }, record: { agentSessionId: "0f0e0d0c-1111-4222-8333-444455556666", updatedAt: "2026-11-20T01:00:00Z", title: "a" } });
    expect(result.current.chats[0]).toMatchObject({ status: "working", agentSessionId: "0f0e0d0c-1111-4222-8333-444455556666", updatedAt: "2026-11-20T01:00:00Z" });
    ipc.push({ chatId: "b", version: 1, head: { agent: "claude", status: "starting", hasEarlier: false } });
    await waitFor(() => expect(result.current.chats.map((chat) => chat.id)).toEqual(["b", "a"]));
    ipc.push({ chatId: "a", version: 3, removed: true, head: { agent: "claude", status: "stopped", hasEarlier: false } });
    expect(result.current.chats.map((chat) => chat.id)).toEqual(["b"]);
    await waitFor(() => expect(ipc.invoke.mock.calls.filter(([channel]) => channel === ipcChannels.structuredChatList)).toHaveLength(3));
    await act(() => result.current.remove("b"));
    expect(ipc.invoke).toHaveBeenCalledWith(ipcChannels.structuredChatClose, { chatId: "b", forget: true });
    expect(result.current.chats).toEqual([]);
    await act(() => result.current.end("x"));
    expect(ipc.invoke).toHaveBeenCalledWith(ipcChannels.structuredChatClose, { chatId: "x" });
  });

  it("keeps one feed per open tab and lets go of the closed ones", () => {
    const ipc = bridge([[]]);
    const feeds = new StructuredChatFeeds(ipc.value);
    const first = feeds.feed(summary("a"));
    expect(feeds.feed(summary("a"))).toBe(first);
    const dispose = vi.spyOn(first, "dispose");
    feeds.keep(["b"]);
    expect(dispose).toHaveBeenCalled();
    expect(feeds.feed(summary("a"))).not.toBe(first);
  });

  it("shows a chat's state as a session's, and continues it in a terminal with its own id", () => {
    expect(chatRowState("waiting", "zh-CN")).toEqual({ state: "waiting", label: "等你回答" });
    expect(chatRowState("stopped", "en")).toEqual({ state: "disconnected", label: "Stopped" });
    expect(chatRowState("idle", "zh-CN", { revision: 1, backgroundTaskCount: 1, subagentCount: 0, totalCount: 1 }))
      .toEqual({ state: "working", label: "后台运行中" });
    expect(chatRowState("idle", "en", { revision: 2, backgroundTaskCount: 0, subagentCount: 0, totalCount: 1 }))
      .toEqual({ state: "connected", label: "Idle" });
    expect(terminalResumeCommand(summary("a", { agentSessionId: "0f0e0d0c-1111-4222-8333-444455556666" }))).toBe("claude --resume 0f0e0d0c-1111-4222-8333-444455556666 --fork-session");
    expect(terminalResumeCommand(summary("a", { agentSessionId: "0f0e0d0c-1111-4222-8333-444455556666", permission: "read-only" }))).toBe("claude --resume 0f0e0d0c-1111-4222-8333-444455556666 --fork-session --permission-mode plan");
    expect(terminalResumeCommand(summary("a", { agentSessionId: "0f0e0d0c-1111-4222-8333-444455556666", permission: "full" }))).toBe("claude --resume 0f0e0d0c-1111-4222-8333-444455556666 --fork-session --dangerously-skip-permissions");
    expect(terminalResumeCommand(summary("a", { agent: "codex", agentSessionId: "019a0000-0000-7000-8000-000000000001" }))).toBe("codex fork 019a0000-0000-7000-8000-000000000001");
    expect(terminalResumeCommand(summary("a", { agent: "codex", agentSessionId: "019a0000-0000-7000-8000-000000000001", permission: "read-only" }))).toBe("codex fork 019a0000-0000-7000-8000-000000000001 --sandbox read-only --ask-for-approval on-request");
    expect(terminalResumeCommand(summary("a", { agent: "codex", agentSessionId: "019a0000-0000-7000-8000-000000000001", permission: "full" }))).toBe("codex fork 019a0000-0000-7000-8000-000000000001 --sandbox danger-full-access --ask-for-approval never");
    expect(terminalResumeCommand(summary("a"))).toBeUndefined();
    expect(terminalResumeCommand(summary("a", { agentSessionId: "x; rm -rf /" }))).toBeUndefined();
  });

  it("propagates and clears runningSummary from pushed head patches", async () => {
    const ipc = bridge([[summary("a", { agent: "antigravity", status: "idle" })]]);
    const { result } = renderHook(() => useStructuredChats(ipc.value));
    await waitFor(() => expect(result.current.chats).toHaveLength(1));

    const activeSummary = { revision: 1, backgroundTaskCount: 1, subagentCount: 0, totalCount: 1 };
    ipc.push({ chatId: "a", version: 2, head: { agent: "antigravity", status: "idle", hasEarlier: false, runningSummary: activeSummary } });
    expect(result.current.chats[0].runningSummary).toEqual(activeSummary);

    // Identical runningSummary does not replace object reference unnecessarily.
    const sameRef = result.current.chats[0];
    ipc.push({ chatId: "a", version: 3, head: { agent: "antigravity", status: "idle", hasEarlier: false, runningSummary: { ...activeSummary } } });
    expect(result.current.chats[0]).toBe(sameRef);

    // Clearing runningSummary removes the field from the summary.
    ipc.push({ chatId: "a", version: 4, head: { agent: "antigravity", status: "idle", hasEarlier: false } });
    expect(result.current.chats[0].runningSummary).toBeUndefined();
  });
});
