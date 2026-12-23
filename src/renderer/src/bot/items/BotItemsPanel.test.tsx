// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ipcChannels } from "../../../../shared/contracts";
import { BotItemsPanel } from "./BotItemsPanel";
import { itemBot, itemsWorld } from "./items.test-support";
import { forgetPullRequestReads } from "./use-bot-items";

afterEach(() => {
  cleanup();
  forgetPullRequestReads();
});

const bot = itemBot;
const world = itemsWorld;

function renderPanel(w: ReturnType<typeof world>, props: Partial<Parameters<typeof BotItemsPanel>[0]> = {}) {
  return render(<BotItemsPanel client={w.client} bots={[{ id: "b1", name: "小助手" }]} conversationIds={["c1"]} onClose={() => undefined} {...props} />);
}

describe("BotItemsPanel", () => {
  it.each(["zh-CN", "en"] as const)("offers linked task completion inline after the user's move (%s)", async (language) => {
    const w = world();
    w.tasks.set("t1", { title: "发布卡片", completed: false });
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "发布事项", status: "working", links: [{ kind: "task", ref: "t1" }] }, bot);
    renderPanel(w, { language });
    fireEvent.click(await screen.findByRole("button", { name: "#1 发布事项" }));
    fireEvent.click(await screen.findByRole("button", { name: language === "en" ? /In progress$/u : /：进行中$/u }));
    fireEvent.click(screen.getByRole("menuitem", { name: language === "en" ? "Done" : "已完成" }));
    const question = language === "en" ? 'Also mark the linked board task "发布卡片" as done?' : "关联的看板任务「发布卡片」也标成完成？";
    expect(await screen.findByText(question)).toBeInTheDocument();
    expect(w.store.get(uid)?.status).toBe("done");
    expect(w.markDone).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: language === "en" ? "Mark done" : "标成完成" }));
    await waitFor(() => expect(w.markDone).toHaveBeenCalledExactlyOnceWith("t1"));
    await waitFor(() => expect(screen.queryByText(question)).not.toBeInTheDocument());
  });

  it("dismisses an inline confirmation with Not now, and never prompts when the task is already done", async () => {
    const w = world();
    w.tasks.set("t1", { title: "发布卡片", completed: false });
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "发布事项", status: "working", links: [{ kind: "task", ref: "t1" }] }, bot);
    renderPanel(w);
    await screen.findByRole("button", { name: "#1 发布事项" });
    act(() => { w.store.ownerStatus({ uids: [uid], to: "done" }, { kind: "owner", device: "desktop" }); });
    fireEvent.click(await screen.findByRole("button", { name: "不用" }));
    await waitFor(() => expect(screen.queryByText("关联的看板任务「发布卡片」也标成完成？")).not.toBeInTheDocument());
    expect(w.markDone).not.toHaveBeenCalled();
    act(() => {
      w.tasks.get("t1")!.completed = true;
      w.store.ownerStatus({ uids: [uid], to: "working" }, { kind: "owner", device: "desktop" });
      w.store.ownerStatus({ uids: [uid], to: "done" }, { kind: "owner", device: "desktop" });
    });
    await waitFor(() => expect(w.store.list(["b1"]).items[0]?.status).toBe("done"));
    expect(screen.queryByText("关联的看板任务「发布卡片」也标成完成？")).not.toBeInTheDocument();
  });

  it("says what will show up before a Bot has items, then lists them by status with all clear", async () => {
    const w = world();
    renderPanel(w);
    expect(await screen.findByText("还没有事项")).toBeInTheDocument();
    expect(screen.getByText(/小助手 接手要做的事时/u)).toBeInTheDocument();
    act(() => {
      const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "合并 PR", status: "working" }, bot);
      w.store.set(uid, { status: "waiting", waitReason: "ci", note: "等 GitHub Actions" }, bot);
      w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "写发布说明" }, bot);
    });
    expect(await screen.findByRole("status")).toHaveTextContent("没有等你处理的事");
    const waiting = screen.getByRole("region", { name: "等待中" });
    expect(within(waiting).getByRole("button", { name: "#1 合并 PR" })).toBeInTheDocument();
    expect(within(waiting).getByText("CI · 等 GitHub Actions")).toBeInTheDocument();
    // Hovering shows what it waits on.
    expect(within(waiting).getByRole("tooltip")).toHaveTextContent("在等 CI：等 GitHub Actions");
    // Planned starts folded, with its count.
    const planned = screen.getByRole("region", { name: "计划中" });
    expect(within(planned).queryByRole("button", { name: "#2 写发布说明" })).not.toBeInTheDocument();
    fireEvent.click(within(planned).getByRole("button", { name: /计划中/u }));
    expect(within(planned).getByRole("button", { name: "#2 写发布说明" })).toBeInTheDocument();
  });

  it("opens an item with its wait, a PR chip read through gh, and moves it to Waiting with a reason", async () => {
    const w = world();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "发布 1.2", status: "working", description: "把 1.2 发到生产", doneMeans: "生产能看到 1.2",
      links: [{ kind: "pr", ref: "https://github.com/acme/app/pull/41" }] }, bot);
    renderPanel(w);
    fireEvent.click(await screen.findByRole("button", { name: "#1 发布 1.2" }));
    expect(await screen.findByText("把 1.2 发到生产")).toBeInTheDocument();
    expect(screen.getByText("生产能看到 1.2")).toBeInTheDocument();
    const chip = await screen.findByRole("button", { name: "acme/app#41 · 已合并 · 检查通过 · 已批准" });
    expect(w.readPr).toHaveBeenCalledWith("https://github.com/acme/app/pull/41");
    fireEvent.click(chip);
    expect(w.invoke).toHaveBeenCalledWith(ipcChannels.externalOpen, { url: "https://github.com/acme/app/pull/41" });

    fireEvent.click(screen.getByRole("button", { name: "改状态：进行中" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /等待中/u }));
    const dialog = await screen.findByRole("dialog", { name: "「发布 1.2」在等什么？" });
    fireEvent.click(within(dialog).getByRole("radio", { name: "部署" }));
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "等运维窗口" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "设为等待中" }));
    await waitFor(() => expect(w.store.get(uid)?.wait).toMatchObject({ reason: "deploy", text: "等运维窗口" }));
    expect(await screen.findByRole("listitem", { name: "在等" })).toHaveTextContent("等运维窗口");
    expect(w.wake).toHaveBeenCalledWith("c1", "b1", expect.stringContaining("等运维窗口"));
  });

  it("answers several questions one line at a time and posts them as one comment", async () => {
    const w = world();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "部署方案", status: "working" }, bot);
    w.store.set(uid, { status: "needs_you", comment: "要你定两件事", ask: { questions: [
      { prompt: "部署到哪里？", options: [{ label: "预发" }, { label: "生产" }], recommended: 0 },
      { prompt: "通知谁？", options: [{ label: "alice" }, { label: "bob" }], multi: true },
    ] } }, bot);
    renderPanel(w);
    const needs = await screen.findByRole("region", { name: "等你处理" });
    expect(within(needs).getAllByText("要你定两件事").length).toBeGreaterThan(0);
    fireEvent.click(within(needs).getByRole("button", { name: "#1 部署方案" }));
    const card = await screen.findByRole("article", { name: "在问你" });
    expect(within(card).getByText("第 1 个问题，共 2 个")).toBeInTheDocument();
    expect(within(card).getByText("部署到哪里？")).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("button", { name: /预发/u }));
    // Held on this Mac, not sent: the step moves on.
    expect(within(card).getByText("第 2 个问题，共 2 个")).toBeInTheDocument();
    expect(within(card).getByText(/已答 1 个，还没发送/u)).toBeInTheDocument();
    expect(w.store.show(uid).events.filter((event) => event.actor.kind === "owner")).toHaveLength(0);
    fireEvent.click(within(card).getByRole("button", { name: "alice" }));
    fireEvent.click(within(card).getByRole("button", { name: "bob" }));
    fireEvent.click(within(card).getByRole("button", { name: "确定" }));
    await waitFor(() => expect(w.store.get(uid)?.status).toBe("working"));
    const answer = w.store.show(uid).events.find((event) => event.kind === "commented" && event.actor.kind === "owner");
    expect(answer?.data.text).toBe("部署到哪里？ → 预发\n通知谁？ → alice, bob");
    expect(w.wake).toHaveBeenCalledTimes(1);
  });

  it("keeps every held answer when together they are too long for one comment", async () => {
    const w = world();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "两段说明", status: "working" }, bot);
    w.store.set(uid, { status: "needs_you", ask: { questions: [{ prompt: "背景？", options: [] }, { prompt: "方案？", options: [] }] } }, bot);
    renderPanel(w);
    fireEvent.click(await screen.findByRole("button", { name: "#1 两段说明" }));
    const box = await screen.findByRole("textbox", { name: "留言" });
    expect(screen.getByText("回复：背景？")).toBeInTheDocument();
    fireEvent.change(box, { target: { value: "甲".repeat(4_500) } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(screen.getByText("回复：方案？")).toBeInTheDocument());
    fireEvent.change(box, { target: { value: "乙".repeat(4_500) } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("超过了一条留言的 8000 字上限");
    // Nothing was sent, both answers are still held, and the box keeps its words.
    expect(w.store.show(uid).events.filter((event) => event.actor.kind === "owner")).toHaveLength(0);
    expect(w.store.get(uid)?.status).toBe("needs_you");
    expect(within(screen.getByRole("article", { name: "在问你" })).getByText(/已答 2 个，还没发送/u)).toBeInTheDocument();
    expect(box).toHaveValue("乙".repeat(4_500));
  });

  it("keeps held answers when Core does not take them, and sends them later", async () => {
    const w = world();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "部署", status: "working" }, bot);
    w.store.set(uid, { status: "needs_you", ask: { questions: [
      { prompt: "部署到哪里？", options: [{ label: "预发" }, { label: "生产" }] },
      { prompt: "通知谁？", options: [{ label: "alice" }, { label: "bob" }] },
    ] } }, bot);
    renderPanel(w);
    fireEvent.click(await screen.findByRole("button", { name: "#1 部署" }));
    const card = await screen.findByRole("article", { name: "在问你" });
    fireEvent.click(within(card).getByRole("button", { name: "预发" }));
    w.failNext("bot-items:comment");
    fireEvent.click(within(card).getByRole("button", { name: "alice" }));
    expect(await within(card).findByRole("alert")).toHaveTextContent("Core 没有响应");
    expect(within(card).getByText(/已答 2 个，还没发送/u)).toBeInTheDocument();
    expect(w.store.get(uid)?.status).toBe("needs_you");
    fireEvent.click(within(card).getByRole("button", { name: "现在就发送" }));
    await waitFor(() => expect(w.store.get(uid)?.status).toBe("working"));
    expect(w.store.show(uid).events.find((event) => event.actor.kind === "owner" && event.kind === "commented")?.data.text).toBe("部署到哪里？ → 预发\n通知谁？ → alice");
  });

  it("sends a typed answer to the question the box names, or a plain comment once its × is closed", async () => {
    const w = world();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "要不要继续", status: "working" }, bot);
    w.store.set(uid, { status: "needs_you", comment: "继续吗？" }, bot);
    renderPanel(w);
    fireEvent.click(await screen.findByRole("button", { name: "#1 要不要继续" }));
    expect(await screen.findByText("回复：继续吗？")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "不作为回答" }));
    fireEvent.change(screen.getByRole("textbox", { name: "留言" }), { target: { value: "我晚点回你" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(w.store.show(uid).events.at(-1)?.data).toMatchObject({ text: "我晚点回你", plain: true }));
    expect(w.store.get(uid)?.status).toBe("needs_you");
    fireEvent.change(screen.getByRole("textbox", { name: "留言" }), { target: { value: "继续" } });
    await waitFor(() => expect(screen.getByText("回复：继续吗？")).toBeInTheDocument());
    fireEvent.keyDown(screen.getByRole("textbox", { name: "留言" }), { key: "Enter", metaKey: true });
    await waitFor(() => expect(w.store.get(uid)?.status).toBe("working"));
  });

  it("snoozes a row from its hover actions and lists it under Snoozed", async () => {
    const w = world();
    w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "以后再看", status: "working" }, bot);
    renderPanel(w);
    fireEvent.click(await screen.findByRole("button", { name: "推迟：以后再看" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /明天/u }));
    const snoozed = await screen.findByRole("region", { name: "已推迟" });
    expect(within(snoozed).getByRole("button", { name: /已推迟/u })).toHaveTextContent("1");
    expect(w.wake).not.toHaveBeenCalled();
  });

  it("keeps unread marks under StrictMode until the user closes the panel", async () => {
    const w = world();
    w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "新消息", status: "working" }, bot);
    const onClose = vi.fn();
    render(<StrictMode><BotItemsPanel client={w.client} bots={[{ id: "b1", name: "小助手" }]} conversationIds={["c1"]} onClose={onClose} /></StrictMode>);
    const row = (await screen.findByRole("button", { name: "#1 新消息" })).closest("li")!;
    expect(within(row).getByRole("img", { name: "有新变化" })).toBeInTheDocument();
    // Opening still marks it seen for next time; the mark stays on screen while the panel is open.
    await waitFor(() => expect(w.invoke).toHaveBeenCalledWith("bot-items:seen", { botId: "b1" }));
    expect(within(row).getByRole("img", { name: "有新变化" })).toBeInTheDocument();
    w.store.comment(w.store.botItems("b1")[0]!.uid, "又有进展", bot);
    w.invoke.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "关闭事项面板" }));
    expect(w.invoke).toHaveBeenCalledWith("bot-items:seen", { botId: "b1" });
    expect(onClose).toHaveBeenCalled();
  });

  it("merges a group's members' items and filters to one member or to what needs the user", async () => {
    const w = world();
    w.store.add({ ownerBotId: "b1", conversationId: "g1", title: "b1 的活", status: "working" }, { kind: "bot", botId: "b1", conversationId: "g1" });
    const other = w.store.add({ ownerBotId: "b2", conversationId: "g1", title: "b2 的问题", status: "working" }, { kind: "bot", botId: "b2", conversationId: "g1" });
    w.store.set(other.uid, { status: "needs_you", comment: "看一下？" }, { kind: "bot", botId: "b2", conversationId: "g1" });
    renderPanel(w, { bots: [{ id: "b1", name: "小助手" }, { id: "b2", name: "审核员" }], group: true, conversationIds: ["g1"] });
    expect(await screen.findByRole("button", { name: "#1 b1 的活" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "#2 b2 的问题" })).toBeInTheDocument();
    // A group's rows name their Bot and chat.
    expect(screen.getByText("小助手 · 发布群")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("combobox", { name: "成员" }), { target: { value: "b1" } });
    expect(screen.queryByRole("button", { name: "#2 b2 的问题" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "只看等我处理" }));
    expect(screen.getByText("没有等你处理的事项。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(screen.getByRole("button", { name: "#2 b2 的问题" })).toBeInTheDocument();
  });
});
