// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotMemoryStore } from "../../../main/bots/BotMemory";
import { CoreDatabase } from "../../../main/core/database";
import { botChannels, type BotChangedEvent } from "../../../shared/bot-contracts";
import { botCoreChannels } from "../../../shared/bot-core-contracts";
import type { BotClient } from "./bot-client";
import { CJK, productText } from "../testing/product-text";
import { BotMemoryTopics } from "./BotMemoryTopics";

afterEach(cleanup);

/** Serves the memory channels from a real store, as the main process does. */
function client() {
  const memory = new BotMemoryStore(new CoreDatabase(":memory:"));
  const listeners = new Set<(event: BotChangedEvent) => void>();
  const handlers: Record<string, (payload: { botId: string; id?: string; text?: string; topic?: string }) => unknown> = {
    [botCoreChannels.memoryTopics]: ({ botId }) => memory.topics(botId),
    [botCoreChannels.memorySave]: ({ botId, id, text, topic }) => memory.save(botId, { ...(id ? { id } : {}), text, ...(topic === undefined ? {} : { topic }) }),
    [botCoreChannels.memoryHistory]: ({ botId }) => memory.history(botId),
    [botCoreChannels.tidyUpGet]: () => null,
    [botChannels.memoryDelete]: ({ botId, id }) => memory.delete(botId, id!),
    [botChannels.memoryClear]: ({ botId }) => memory.clear(botId),
  };
  const fake = {
    invoke: async (channel: string, payload: { botId: string }) => handlers[channel](payload),
    onChanged: (listener: (event: BotChangedEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as BotClient;
  return { memory, client: fake, emit: () => listeners.forEach((listener) => listener({ conversationIds: [] })) };
}

describe("BotMemoryTopics", () => {
  it("lists what the Bot wrote and refreshes when a reply writes more", async () => {
    const t = client();
    t.memory.apply("b1", "c1", [{ op: "add", id: "", text: "用户喜欢简短的回复" }]);
    render(<BotMemoryTopics client={t.client} botId="b1" />);
    expect(await screen.findByText("用户喜欢简短的回复")).toBeInTheDocument();
    expect(screen.getByText(/Bot 记下/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "整理…" })).toBeNull();
    t.memory.apply("b1", "c1", [{ op: "add", id: "", text: "项目用 npm" }]);
    t.emit();
    expect(await screen.findByText("项目用 npm")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "整理…" })).toBeEnabled();
  });

  it("adds, rewrites and deletes entries, and says why a secret is refused", async () => {
    const t = client();
    render(<BotMemoryTopics client={t.client} botId="b1" />);
    expect(await screen.findByText(/还没有记忆/u)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "添加一条" }));
    fireEvent.change(screen.getByRole("textbox", { name: "记忆内容" }), { target: { value: "周报发给 alice" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    // A textarea reads as its value; the saved entry is the paragraph in the list.
    expect(await screen.findByText("周报发给 alice", { selector: "p" })).toBeInTheDocument();
    expect(screen.getByText(/你写的/u)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "编辑：周报发给 alice" }));
    fireEvent.change(screen.getByRole("textbox", { name: "记忆内容" }), { target: { value: "周报发给 bob" } });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "记忆内容" }), { key: "Enter", metaKey: true });
    expect(await screen.findByText("周报发给 bob", { selector: "p" })).toBeInTheDocument();
    expect(t.memory.list("b1").map((entry) => entry.text)).toEqual(["周报发给 bob"]);

    fireEvent.click(screen.getByRole("button", { name: "添加一条" }));
    fireEvent.change(screen.getByRole("textbox", { name: "记忆内容" }), { target: { value: `token: ghp_${"test".repeat(8)}1` } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("不能写密码、token、密钥等秘密");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));

    fireEvent.click(screen.getByRole("button", { name: "删除：周报发给 bob" }));
    await waitFor(() => expect(screen.queryByText("周报发给 bob")).toBeNull());
  });

  it("keeps a pending tidy-up visible in an empty notebook and localizes stored diagnostics", async () => {
    const t = client();
    const invoke: BotClient["invoke"] = async <T,>(channel: string, payload?: unknown) =>
      channel === botCoreChannels.tidyUpGet
        ? { id: "d1", ops: [], lines: [], skipped: ["第 2 个合并：没有写要动哪几行"] } as T
        : t.client.invoke<T>(channel, payload);
    const view = render(<BotMemoryTopics client={{ ...t.client, invoke }} botId="b1" language="en" />);
    expect(await screen.findByText("No memories yet.")).toBeInTheDocument();
    const draft = await screen.findByRole("region", { name: "Tidy-up draft" });
    expect(within(draft).getByText("Suggestion 2: No lines specified")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add a line" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Memory text" }), { target: { value: `token: ghp_${"test".repeat(8)}1` } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Remove passwords, tokens and keys before saving.");
    expect(productText(view.container)).not.toMatch(CJK);
  });

  it("does not let a slow memory read replace a newer change", async () => {
    const t = client();
    t.memory.save("b1", { text: "旧内容" });
    let releaseSlow: ((value: unknown) => void) | undefined;
    let reads = 0;
    const invoke = vi.fn((channel: string, payload: { botId: string }) => {
      if (channel !== botCoreChannels.memoryTopics) return t.client.invoke(channel, payload);
      reads += 1;
      if (reads === 2) return new Promise((resolve) => { releaseSlow = resolve; });
      return Promise.resolve(t.memory.topics(payload.botId));
    });
    const listeners = new Set<(event: BotChangedEvent) => void>();
    const panelClient = { invoke, onChanged: (listener: (event: BotChangedEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    } } as unknown as BotClient;
    render(<BotMemoryTopics client={panelClient} botId="b1" />);
    expect(await screen.findByText("旧内容")).toBeInTheDocument();
    act(() => { listeners.forEach((listener) => listener({ conversationIds: ["c1"] })); });
    t.memory.save("b1", { text: "新内容" });
    act(() => { listeners.forEach((listener) => listener({ conversationIds: ["c1"] })); });
    await act(async () => { releaseSlow?.({ entries: [], topics: [], omittedIds: [] }); });
    expect(await screen.findByText("新内容")).toBeInTheDocument();
    expect(reads).toBe(3);
  });

  it("does not expose one Bot's memory or edit draft while changing to another Bot", async () => {
    const t = client();
    t.memory.save("b1", { text: "Bot 一的记忆" });
    t.memory.save("b2", { text: "Bot 二的记忆" });
    const view = render(<BotMemoryTopics client={t.client} botId="b1" />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑：Bot 一的记忆" }));
    view.rerender(<BotMemoryTopics client={t.client} botId="b2" />);
    expect(screen.queryByText("Bot 一的记忆")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "记忆内容" })).toBeNull();
    expect(await screen.findByText("Bot 二的记忆")).toBeInTheDocument();
  });

  it("keeps an unsaved edit accessible if the entry disappears outside the panel", async () => {
    const t = client();
    const original = t.memory.save("b1", { text: "旧记忆" });
    render(<BotMemoryTopics client={t.client} botId="b1" />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑：旧记忆" }));
    fireEvent.change(screen.getByRole("textbox", { name: "记忆内容" }), { target: { value: "我的未保存修改" } });
    t.memory.delete("b1", original.id);
    t.emit();
    expect(await screen.findByRole("alert")).toHaveTextContent("已被删除");
    expect(screen.getByRole("textbox", { name: "记忆内容" })).toHaveValue("我的未保存修改");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByRole("button", { name: "添加一条" })).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("clears everything only after a second click, and marks entries past the budget", async () => {
    const t = client();
    for (let index = 0; index < 11; index += 1) t.memory.save("b1", { text: `${index}`.padEnd(400, "。") });
    render(<BotMemoryTopics client={t.client} botId="b1" />);
    const list = await screen.findByRole("list", { name: "记事本" });
    expect(within(list).getAllByText(/篇幅外/u)).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "清空…" }));
    expect(screen.getByText("清空全部 11 条？")).toBeInTheDocument();
    expect(t.memory.list("b1")).toHaveLength(11);
    fireEvent.click(screen.getByRole("button", { name: "清空" }));
    expect(await screen.findByText(/还没有记忆/u)).toBeInTheDocument();
    expect(t.memory.list("b1")).toEqual([]);
  });
});
