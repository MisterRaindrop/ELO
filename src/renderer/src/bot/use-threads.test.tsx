// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { botChannels, type ThreadSummary } from "../../../shared/bot-contracts";
import type { BotClient } from "./bot-client";
import { useThreads } from "./TaskThreads";

afterEach(() => cleanup());

const thread = (id: string, title: string): ThreadSummary => ({ id, taskId: `task-${id}`, title, status: "waiting", unread: false } as ThreadSummary);

describe("useThreads", () => {
  it("refreshes the parent list when an execution changes only a known child thread", async () => {
    let status: ThreadSummary["status"] = "running";
    let notify: ((event: { conversationIds: string[] }) => void) | undefined;
    const client = {
      invoke: vi.fn(async (channel: string) => channel === botChannels.threads
        ? [{ ...thread("child-1", "编译"), status }] : undefined),
      onChanged: (listener: typeof notify) => { notify = listener; return () => { notify = undefined; }; },
    } as unknown as BotClient;
    const { result } = renderHook(() => useThreads(client, "parent", true));
    await waitFor(() => expect(result.current[0]?.status).toBe("running"));
    status = "waiting";
    act(() => notify?.({ conversationIds: ["child-1"] }));
    await waitFor(() => expect(result.current[0]?.status).toBe("waiting"));
  });

  it("never hands one conversation's threads to another while the new list loads", async () => {
    const lists: Record<string, ThreadSummary[]> = {
      "conversation-a": [thread("thread-a1", "修复导入")],
      "conversation-b": [thread("thread-b1", "补文档")],
    };
    const pending = new Map<string, () => void>();
    const client = {
      invoke: vi.fn((channel: string, payload?: unknown) => {
        if (channel !== botChannels.threads) return Promise.resolve(undefined);
        const { conversationId } = payload as { conversationId: string };
        return new Promise((resolve) => pending.set(conversationId, () => resolve(lists[conversationId])));
      }),
      onChanged: () => () => undefined,
    } as unknown as BotClient;
    const seen: Array<{ parentId: string; ids: string[] }> = [];
    const { rerender } = renderHook(({ parentId }) => {
      const threads = useThreads(client, parentId, true);
      seen.push({ parentId, ids: threads.map((item) => item.id) });
      return threads;
    }, { initialProps: { parentId: "conversation-a" } });
    await waitFor(() => expect(pending.has("conversation-a")).toBe(true));
    await act(async () => { pending.get("conversation-a")?.(); });
    expect(seen.at(-1)).toEqual({ parentId: "conversation-a", ids: ["thread-a1"] });

    rerender({ parentId: "conversation-b" });
    await waitFor(() => expect(pending.has("conversation-b")).toBe(true));
    await act(async () => { pending.get("conversation-b")?.(); });

    expect(seen.filter((entry) => entry.parentId === "conversation-b" && entry.ids.includes("thread-a1"))).toEqual([]);
    expect(seen.at(-1)).toEqual({ parentId: "conversation-b", ids: ["thread-b1"] });
  });
});
