// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QueuedBotMessage } from "../../../../shared/bot-contracts";
import { BotQueuedTray, type BotQueuedTrayProps } from "./BotQueuedTray";

afterEach(cleanup);

function message(overrides: Partial<QueuedBotMessage> = {}): QueuedBotMessage {
  return {
    id: "q1",
    clientMessageId: "client-1",
    conversationId: "conversation-1",
    targetExecutionId: "execution-1",
    targetAgentId: "codex",
    text: "先检查类型错误",
    revision: 4,
    order: 10,
    state: "queued",
    submittedAt: "2026-11-30T12:00:00.000Z",
    ...overrides,
  };
}

const messages = [
  message(),
  message({ id: "q2", clientMessageId: "client-2", targetAgentId: "claude", text: "然后检查测试", revision: 7, order: 20 }),
  message({ id: "q3", clientMessageId: "client-3", targetAgentId: "antigravity", text: "最后检查界面", revision: 9, order: 30 }),
];

function setup(overrides: Partial<BotQueuedTrayProps> = {}) {
  const props: BotQueuedTrayProps = {
    items: messages,
    onUpdate: vi.fn(),
    onCancel: vi.fn(),
    ...overrides,
  };
  return { ...render(<BotQueuedTray {...props} />), props };
}

function row(index = 0): HTMLElement {
  return screen.getAllByRole("listitem")[index]!;
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe("BotQueuedTray", () => {
  it("renders nothing for an empty queue", () => {
    const { container } = setup({ items: [] });
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
  });

  it("renders the count, order badges and target agent names in persisted order without mutating items", () => {
    const items = Object.freeze([messages[2]!, messages[0]!, messages[1]!]);
    setup({ items });
    expect(screen.getByRole("region", { name: "待发送消息队列" })).toBeInTheDocument();
    expect(screen.getByText("待发送（3 条）")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem").map((item) => item.getAttribute("aria-label"))).toEqual([
      "第 1 条待发送消息，Codex", "第 2 条待发送消息，Claude Code", "第 3 条待发送消息，Antigravity",
    ]);
    for (let index = 0; index < messages.length; index++) {
      expect(within(row(index)).getByText(String(index + 1))).toBeInTheDocument();
      expect(within(row(index)).getByText(messages[index]!.text)).toBeInTheDocument();
    }
    expect(items.map((item) => item.id)).toEqual(["q3", "q1", "q2"]);
  });

  it("collapses and expands the list with an accessible header toggle", () => {
    setup();
    const toggle = screen.getByRole("button", { name: "待发送（3 条）" });
    const list = screen.getByRole("list");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveAttribute("aria-controls", list.id);
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(list).not.toBeVisible();
    expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(list).toBeVisible();
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });

  it("saves an inline edit with the id, captured revision and exact new text", async () => {
    const { props } = setup();
    fireEvent.click(within(row()).getByRole("button", { name: "编辑" }));
    const editor = screen.getByRole("textbox", { name: "编辑第 1 条待发送消息" });
    expect(editor).toHaveFocus();
    expect(editor).toHaveValue(messages[0]!.text);
    fireEvent.change(editor, { target: { value: "先检查类型错误\n再修复回归  " } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(props.onUpdate).toHaveBeenCalledWith("q1", 4, "先检查类型错误\n再修复回归  ");
    await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument());
  });

  it("cancels an edit and opens the original text again without updating", () => {
    const { props } = setup();
    fireEvent.click(within(row()).getByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "未保存的草稿" } });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(row()).getByText(messages[0]!.text)).toBeInTheDocument();
    expect(props.onUpdate).not.toHaveBeenCalled();
    fireEvent.click(within(row()).getByRole("button", { name: "编辑" }));
    expect(screen.getByRole("textbox")).toHaveValue(messages[0]!.text);
  });

  it.each(["metaKey", "ctrlKey"] as const)("saves using %s + Enter", async (modifier) => {
    const { props } = setup();
    fireEvent.click(within(row(1)).getByRole("button", { name: "编辑" }));
    const editor = screen.getByRole("textbox");
    fireEvent.change(editor, { target: { value: "检查失败用例" } });
    fireEvent.keyDown(editor, { key: "Enter", [modifier]: true });
    expect(props.onUpdate).toHaveBeenCalledWith("q2", 7, "检查失败用例");
    await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument());
  });

  it("cancels with Escape and leaves ordinary Enter and composing shortcuts alone", () => {
    const { props } = setup();
    fireEvent.click(within(row()).getByRole("button", { name: "编辑" }));
    const editor = screen.getByRole("textbox");
    fireEvent.change(editor, { target: { value: "不要保存" } });
    fireEvent.keyDown(editor, { key: "Enter" });
    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true, isComposing: true });
    expect(props.onUpdate).not.toHaveBeenCalled();
    expect(editor).toBeInTheDocument();
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(props.onUpdate).not.toHaveBeenCalled();
  });

  it("disables conflicting row actions, resuming and collapsing while editing", () => {
    setup({
      items: [messages[0]!, message({ id: "paused", order: 20, state: "paused" })],
      onMove: vi.fn(), onSendNow: vi.fn(), onResume: vi.fn(),
    });
    fireEvent.click(within(row()).getByRole("button", { name: "编辑" }));
    for (const label of ["编辑", "上移", "下移", "删除", "立即发送"]) {
      for (const button of screen.getAllByRole("button", { name: label })) expect(button).toBeDisabled();
    }
    expect(screen.getByRole("button", { name: "继续队列" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "待发送（2 条）" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "保存" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "取消" })).toBeEnabled();
  });

  it("prevents a blank text-only edit from being saved", () => {
    const { props } = setup();
    fireEvent.click(within(row()).getByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: " \n " } });
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", metaKey: true });
    expect(props.onUpdate).not.toHaveBeenCalled();
  });

  it("preserves the captured revision when an updated snapshot arrives during editing", async () => {
    const { props, rerender } = setup();
    fireEvent.click(within(row()).getByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "我的修改" } });
    rerender(<BotQueuedTray {...props} items={[message({ revision: 5, text: "其他窗口的修改" })]} />);
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(props.onUpdate).toHaveBeenCalledWith("q1", 4, "我的修改");
    await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument());
  });

  it("locks a pending save, avoids duplicate submissions and keeps the draft after failure for retry", async () => {
    const save = deferred();
    const onUpdate = vi.fn<BotQueuedTrayProps["onUpdate"]>().mockReturnValueOnce(save.promise).mockResolvedValueOnce();
    setup({ onUpdate, onMove: vi.fn(), onSendNow: vi.fn() });
    fireEvent.click(within(row()).getByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "保留这份修改" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("textbox")).toBeDisabled();
    expect(screen.getByRole("button", { name: "取消" })).toBeDisabled();
    expect(screen.getByRole("region")).toHaveAttribute("aria-busy", "true");
    await act(async () => { save.reject(new Error("版本已更新，请重试")); });
    expect(screen.getByRole("alert")).toHaveTextContent("版本已更新，请重试");
    expect(screen.getByRole("textbox")).toHaveValue("保留这份修改");
    expect(screen.getByRole("textbox")).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument());
    expect(onUpdate).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("cancels a queue item with its revision", async () => {
    const { props } = setup();
    fireEvent.click(within(row(1)).getByRole("button", { name: "删除" }));
    expect(props.onCancel).toHaveBeenCalledWith("q2", 7);
    await waitFor(() => expect(screen.getByRole("region")).toHaveAttribute("aria-busy", "false"));
  });

  it("shows sending state and disables all mutations on a sending row", () => {
    const onSendNow = vi.fn();
    const onMove = vi.fn();
    const { props } = setup({ items: [message({ state: "sending" }), messages[1]!], onMove, onSendNow });
    expect(within(row()).getByText("发送中…")).toBeInTheDocument();
    for (const button of within(row()).getAllByRole("button")) {
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(within(row()).queryByRole("button", { name: "立即发送" })).not.toBeInTheDocument();
    expect(within(row(1)).getByRole("button", { name: "上移" })).toBeDisabled();
    expect(props.onCancel).not.toHaveBeenCalled();
    expect(props.onUpdate).not.toHaveBeenCalled();
    expect(onMove).not.toHaveBeenCalled();
    expect(onSendNow).not.toHaveBeenCalled();
  });

  it("honors busyId and prevents another row from moving across the busy item", () => {
    setup({ busyId: "q2", onMove: vi.fn(), onSendNow: vi.fn() });
    for (const button of within(row(1)).getAllByRole("button")) expect(button).toBeDisabled();
    expect(within(row()).getByRole("button", { name: "编辑" })).toBeEnabled();
    expect(within(row()).getByRole("button", { name: "下移" })).toBeDisabled();
    expect(within(row(2)).getByRole("button", { name: "上移" })).toBeDisabled();
  });

  it.each([
    { index: 1, action: "上移", id: "q2", beforeId: "q1", revision: 7 },
    { index: 2, action: "上移", id: "q3", beforeId: "q2", revision: 9 },
    { index: 0, action: "下移", id: "q1", beforeId: "q3", revision: 4 },
    { index: 1, action: "下移", id: "q2", beforeId: null, revision: 7 },
  ])("moves $id with $action using beforeId=$beforeId and its revision", async ({ index, action, id, beforeId, revision }) => {
    const onMove = vi.fn();
    setup({ items: [messages[2]!, messages[0]!, messages[1]!], onMove });
    fireEvent.click(within(row(index)).getByRole("button", { name: action }));
    expect(onMove).toHaveBeenCalledExactlyOnceWith(id, beforeId, revision);
    await waitFor(() => expect(screen.getByRole("region")).toHaveAttribute("aria-busy", "false"));
  });

  it("disables moves past the boundaries and omits reordering when unavailable or unnecessary", () => {
    const { props, rerender } = setup({ onMove: vi.fn() });
    expect(within(row()).getByRole("button", { name: "上移" })).toBeDisabled();
    expect(within(row(2)).getByRole("button", { name: "下移" })).toBeDisabled();
    rerender(<BotQueuedTray {...props} items={[messages[0]!]} />);
    expect(screen.queryByRole("button", { name: /上移|下移/u })).not.toBeInTheDocument();
    rerender(<BotQueuedTray {...props} onMove={undefined} />);
    expect(screen.queryByRole("button", { name: /上移|下移/u })).not.toBeInTheDocument();
  });

  it.each([false, true])("sends immediately with the revision (canSteer=%s)", async (canSteer) => {
    const onSendNow = vi.fn();
    setup({ canSteer, onSendNow });
    fireEvent.click(within(row(1)).getByRole("button", { name: canSteer ? "补充当前轮" : "立即发送" }));
    expect(onSendNow).toHaveBeenCalledExactlyOnceWith("q2", 7);
    await waitFor(() => expect(screen.getByRole("region")).toHaveAttribute("aria-busy", "false"));
  });

  it("only offers send-now for queued items when a handler is provided", () => {
    const { props, rerender } = setup();
    expect(screen.queryByRole("button", { name: "立即发送" })).not.toBeInTheDocument();
    rerender(<BotQueuedTray {...props} onSendNow={vi.fn()} items={[
      message({ state: "paused" }),
      message({ id: "q2", order: 20, state: "unconfirmed" }),
      message({ id: "q3", order: 30, state: "cancelled" }),
    ]} />);
    expect(screen.queryByRole("button", { name: "立即发送" })).not.toBeInTheDocument();
  });

  it("retries an unconfirmed item with its revision and prevents repeated clicks until settled", async () => {
    const retry = deferred();
    const onSendNow = vi.fn(() => retry.promise);
    const { props, rerender } = setup({ items: [message({ state: "unconfirmed" })] });
    expect(screen.queryByRole("button", { name: "重新发送" })).not.toBeInTheDocument();
    rerender(<BotQueuedTray {...props} canSteer onSendNow={onSendNow} />);
    fireEvent.click(screen.getByRole("button", { name: "重新发送" }));
    expect(onSendNow).toHaveBeenCalledExactlyOnceWith("q1", 4);
    expect(screen.getByRole("button", { name: "重新发送" })).toBeDisabled();
    await act(async () => { retry.resolve(); });
    expect(screen.getByRole("button", { name: "重新发送" })).toBeEnabled();
  });

  it.each([
    { state: "paused" as const, label: "已暂停", pauseReason: "上一轮执行失败，等待恢复" },
    { state: "unconfirmed" as const, label: "结果未确认", pauseReason: "连接中断，无法确认投递结果" },
  ])("shows the $state reason and resumes the queue, including while collapsed", async ({ state, label, pauseReason }) => {
    const resume = deferred();
    const onResume = vi.fn(() => resume.promise);
    setup({ items: [message({ state, pauseReason })], onResume });
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(pauseReason);
    fireEvent.click(screen.getByRole("button", { name: "待发送（1 条）" }));
    expect(screen.getByRole("status")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "继续队列" }));
    expect(onResume).toHaveBeenCalledExactlyOnceWith();
    expect(screen.getByRole("button", { name: "继续队列" })).toBeDisabled();
    await act(async () => { resume.resolve(); });
    expect(screen.getByRole("button", { name: "继续队列" })).toBeEnabled();
  });

  it("shows distinct pause reasons once, provides fallbacks and disables resume without a handler", () => {
    setup({ items: [
      message({ state: "paused", pauseReason: "需要重新连接" }),
      message({ id: "q2", order: 20, state: "paused", pauseReason: "需要重新连接" }),
      message({ id: "q3", order: 30, state: "unconfirmed" }),
      message({ id: "q4", order: 40, state: "paused", pauseReason: "  " }),
    ] });
    const banner = screen.getByRole("status");
    expect(within(banner).getAllByText("需要重新连接")).toHaveLength(1);
    expect(banner).toHaveTextContent("上一条消息的发送结果未确认");
    expect(banner).toHaveTextContent("上一轮执行出现错误");
    expect(within(banner).getByRole("button", { name: "继续队列" })).toBeDisabled();
  });

  it("does not show a pause banner for an ordinary queued or sending queue", () => {
    setup({ items: [messages[0]!, message({ id: "q2", order: 20, state: "sending" })] });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "继续队列" })).not.toBeInTheDocument();
  });

  it("handles synchronous action failures and allows a retry", async () => {
    const onCancel = vi.fn().mockImplementationOnce(() => { throw new Error("连接已断开"); });
    setup({ onCancel });
    fireEvent.click(within(row()).getByRole("button", { name: "删除" }));
    expect(screen.getByRole("alert")).toHaveTextContent("连接已断开");
    expect(within(row()).getByRole("button", { name: "删除" })).toBeEnabled();
    fireEvent.click(within(row()).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(onCancel).toHaveBeenCalledTimes(2);
  });
});
