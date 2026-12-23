// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useSyncExternalStore } from "react";
import { ActivityPanel } from "./ActivityPanel";
import { buildActivityThreads, noActivityMarks } from "./activity-threads";
import { itemBot, itemsWorld } from "../bot/items/items.test-support";
import type { NeedsYouRow } from "../../../shared/needs-you";
import type { Language } from "../../../shared/contracts";

afterEach(cleanup);

function Feed({ w, language }: { w: ReturnType<typeof itemsWorld>; language: Language }) {
  useSyncExternalStore(w.client.onChanged, () => w.store.boardCompletions().length, () => 0);
  const rows = w.store.boardCompletions().filter((prompt) => prompt.source === "activity").map((prompt): NeedsYouRow => ({
    key: `board:${prompt.eventId}:${prompt.taskId}`, kind: "item", approval: false, title: prompt.title, detail: "pending", at: prompt.at, boardCompletion: prompt,
  }));
  const threads = buildActivityThreads({ hosts: [], botRows: rows, unreadCompleted: new Set(), marks: noActivityMarks, language });
  return <ActivityPanel language={language} threads={threads} prefs={{ unreadOnly: false, hosts: null, collapsed: [] }} hosts={[]} attention={rows.length} onClose={() => {}} onOpenSession={() => {}} />;
}

describe("linked board confirmations in Activity", () => {
  it.each(["zh-CN", "en"] as const)("offers the Bot completion in Activity and dismisses it (%s)", async (language) => {
    const w = itemsWorld();
    Object.defineProperty(window, "moshi", { configurable: true, value: { invoke: w.client.invoke } });
    w.tasks.set("t1", { title: "发布卡片", completed: false });
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "发布事项", status: "working", links: [{ kind: "task", ref: "t1" }] }, itemBot);
    w.store.set(uid, { status: "done" }, itemBot);
    render(<Feed w={w} language={language} />);
    const text = language === "en" ? 'Also mark the linked board task "发布卡片" as done?' : "关联的看板任务「发布卡片」也标成完成？";
    expect(screen.getByText(text)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: language === "en" ? "Not now" : "不用" }));
    await waitFor(() => expect(screen.queryByText(text)).not.toBeInTheDocument());
    expect(w.markDone).not.toHaveBeenCalled();
  });

  it("moves the linked task only when Mark done is chosen", async () => {
    const w = itemsWorld();
    Object.defineProperty(window, "moshi", { configurable: true, value: { invoke: w.client.invoke } });
    w.tasks.set("t1", { title: "发布卡片", completed: false });
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "发布事项", status: "working", links: [{ kind: "task", ref: "t1" }] }, itemBot);
    w.store.set(uid, { status: "done" }, itemBot);
    render(<Feed w={w} language="en" />);
    expect(w.markDone).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Mark done" }));
    await waitFor(() => expect(w.markDone).toHaveBeenCalledExactlyOnceWith("t1"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Mark done" })).not.toBeInTheDocument());
  });
});
