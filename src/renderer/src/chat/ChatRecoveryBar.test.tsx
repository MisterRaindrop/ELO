// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatFeed, ChatSnapshot } from "./chat-feed";
import { ChatView } from "./ChatView";
import { StructuredChatFeed } from "./structured-chat-feed";

afterEach(cleanup);

function feedWith(snapshot: Partial<ChatSnapshot>, recover?: ChatFeed["recover"]) {
  let listener: ((next: ChatSnapshot) => void) | undefined;
  let current: ChatSnapshot = {
    agent: "claude",
    status: "stopped",
    resumable: true,
    events: [],
    hasEarlier: false,
    ...snapshot,
  };
  const feed: ChatFeed = {
    subscribe: (next) => {
      listener = next;
      next(current);
      return () => {
        listener = undefined;
      };
    },
    loadEarlier: async () => undefined,
    send: async () => undefined,
    answer: async () => undefined,
    stop: async () => undefined,
    dispose: () => undefined,
    ...(recover ? { recover } : {}),
  };
  return {
    feed,
    push: (next: Partial<ChatSnapshot>) =>
      act(() => {
        current = { ...current, ...next };
        listener?.(current);
      }),
  };
}

describe("a turn cut short in the chat", () => {
  it("offers 继续 for a turn a restart cut, and leaves once it is picked up", async () => {
    const recover = vi.fn(async () => undefined);
    const { feed, push } = feedWith(
      { recovery: { kind: "restart", action: "continue", text: "Moshi 上次退出时这一轮还没做完。" } },
      recover,
    );
    const { container } = render(<ChatView feed={feed} language="zh-CN" />);
    expect(container.querySelector('.chat-recovery[data-chat="card"]')).toBeTruthy();
    expect(screen.getByText("Moshi 上次退出时这一轮还没做完。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(recover).toHaveBeenCalledWith("now");
    push({ recovery: undefined, status: "working" });
    await waitFor(() => expect(screen.queryByRole("status", { name: "中断的这一轮" })).toBeNull());
  });

  it("offers 重试 for a failed turn and shows why picking it up failed", async () => {
    const recover = vi.fn(async () => {
      throw new Error("主机连不上");
    });
    const { feed } = feedWith(
      { status: "idle", recovery: { kind: "failed", action: "retry", text: "这一轮出错了：API Error。" } },
      recover,
    );
    render(<ChatView feed={feed} language="zh-CN" />);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "主机连不上");
  });

  it("says when Moshi continues by itself, with 现在继续 and 不自动继续, in English too", async () => {
    const recover = vi.fn(async () => undefined);
    const { feed } = feedWith(
      {
        recovery: {
          kind: "usage_limit",
          action: "continue",
          text: "Claude 用量已达上限。",
          continueAt: "2026-11-24T11:01:00.000Z",
        },
      },
      recover,
    );
    render(<ChatView feed={feed} language="en" />);
    fireEvent.click(screen.getByRole("button", { name: "Don't continue automatically" }));
    expect(recover).toHaveBeenCalledWith("cancel");
    fireEvent.click(await screen.findByRole("button", { name: "Continue now" }));
    expect(recover).toHaveBeenLastCalledWith("now");
  });

  it("shows nothing for a feed that cannot pick turns up", () => {
    const { feed } = feedWith({ recovery: { kind: "restart", action: "continue", text: "中断" } });
    render(<ChatView feed={feed} language="zh-CN" />);
    expect(screen.queryByText("中断")).toBeNull();
  });

  it("asks main through the structured chat feed", async () => {
    const invoke = vi.fn(async () => undefined);
    const feed = new StructuredChatFeed("chat-1", { bridge: { invoke: invoke as never } });
    await feed.recover("cancel");
    expect(invoke).toHaveBeenCalledWith("structured-chat:recover", { chatId: "chat-1", action: "cancel" });
  });
});
