// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActionProposal } from "../../../main/voice/action-broker";
import { VoiceActionApprovalCard } from "./VoiceActionApprovalCard";

afterEach(cleanup);

const common = {
  id: "proposal-1",
  sessionId: "voice-session",
  paramsHash: "a".repeat(64),
  targetVersion: "rev-2",
  targetDisplayName: "发布项目",
  sourceAttribution: [],
  tainted: false,
  createdAt: 1000,
  expiresAt: 5000,
  idempotencyKey: "once-1",
} satisfies Partial<ActionProposal>;

const createTask: ActionProposal = {
  ...common,
  level: "L2",
  neverAlwaysAllow: false,
  action: "create_task",
  target: { kind: "board", id: "board-1" },
  params: { title: "检查发布", description: "确认制品\n核对签名", stage: "todo", priority: "high" },
};

const l3Actions = [
  { action: "send_to_session", target: { kind: "session", id: "session-1" }, label: "派活给终端 Agent" },
  { action: "send_to_bot", target: { kind: "bot", id: "bot-1" }, label: "派活给 Bot" },
  { action: "reply_bot_question", target: { kind: "bot_question", id: "question-1" }, label: "回答 Bot 提问" },
] as const;

describe("VoiceActionApprovalCard", () => {
  it("shows the full task proposal and passes the original proposal to both decisions", () => {
    const onApproveOnce = vi.fn();
    const onReject = vi.fn();
    render(<VoiceActionApprovalCard proposal={createTask} onApproveOnce={onApproveOnce} onReject={onReject} />);
    const article = screen.getByRole("article", { name: /L2\s*新建任务/ });
    const card = within(article);
    expect(article).toHaveClass("voice-approval-card", "settings-box");
    expect(card.getByText("L2")).toHaveClass("voice-status-chip");
    expect(card.getByText("L2")).toHaveAttribute("data-level", "L2");
    expect(card.getByText("发布项目")).toBeVisible();
    const parameters = within(card.getByRole("region", { name: "动作参数" }));
    expect(parameters.getByText("检查发布")).toBeVisible();
    expect(parameters.getByText("确认制品\n核对签名", { selector: "code", normalizer: (text) => text })).toBeVisible();
    expect(parameters.getByText("todo")).toBeVisible();
    expect(parameters.getByText("high")).toBeVisible();
    expect(card.queryByText(/Agent 权限模式/)).toBeNull();
    expect(card.queryByRole("alert")).toBeNull();
    fireEvent.click(card.getByRole("button", { name: "允许一次" }));
    expect(onApproveOnce).toHaveBeenCalledExactlyOnceWith(createTask);
    expect(onReject).not.toHaveBeenCalled();
    fireEvent.click(card.getByRole("button", { name: "拒绝" }));
    expect(onReject).toHaveBeenCalledExactlyOnceWith(createTask);
  });

  it("shows the destination stage and falls back to the target ID", () => {
    const proposal: ActionProposal = {
      ...common, targetDisplayName: undefined, level: "L2", neverAlwaysAllow: false,
      action: "update_task_stage", target: { kind: "task", id: "task-123" }, params: { stage: "done" },
    };
    render(<VoiceActionApprovalCard language="en" proposal={proposal} onApproveOnce={vi.fn()} onReject={vi.fn()} />);
    expect(screen.getByRole("heading", { name: /L2\s*Move task to another stage/ })).toBeVisible();
    expect(screen.getByText("task-123")).toBeVisible();
    expect(screen.getByText("Destination stage")).toBeVisible();
    expect(screen.getByText("done")).toBeVisible();
  });

  it.each(l3Actions)("shows Agent mode and offers only one-time approval for $action", ({ label, ...action }) => {
    const proposal: ActionProposal = {
      ...common, ...action, level: "L3", neverAlwaysAllow: true, targetAgentMode: "read-only",
      params: { text: "复核今天的构建结果" },
    };
    render(<VoiceActionApprovalCard proposal={proposal} onApproveOnce={vi.fn()} onReject={vi.fn()} />);
    expect(screen.getByRole("heading", { name: new RegExp(`L3\\s*${label}`) })).toBeVisible();
    expect(screen.getByText("L3")).toHaveAttribute("data-level", "L3");
    expect(screen.getByText("Agent 权限模式 · read-only")).toHaveClass("voice-approval-card__agent-mode");
    expect(screen.getByText("复核今天的构建结果")).toBeVisible();
    const buttons = screen.getAllByRole("button");
    expect(buttons.map((button) => button.textContent)).toEqual(["拒绝", "允许一次"]);
    expect(buttons[0].parentElement).toHaveClass("voice-approval-card__actions");
    expect(buttons[1]).toHaveClass("settings-button--primary");
    expect(screen.queryByText("总是允许")).toBeNull();
  });

  it("warns on tainted input and renders full external content as plain text", () => {
    const text = `<img src="unexpected" onerror="bad()">\n${"终端内容".repeat(300)}\n末尾参数`;
    const proposal: ActionProposal = {
      ...common, action: "send_to_bot", target: { kind: "bot", id: "bot-1" },
      level: "L3", targetAgentMode: "workspace-write", neverAlwaysAllow: false,
      tainted: true, sourceAttribution: [{ source: "终端", ref: "build-log", tainted: true }],
      params: { text },
    };
    const { container } = render(<VoiceActionApprovalCard proposal={proposal} onApproveOnce={vi.fn()} onReject={vi.fn()} />);
    expect(screen.getByRole("alert")).toHaveTextContent("内容来自外部对话或终端，请核对参数");
    expect(screen.getByRole("alert")).toHaveClass("voice-approval-card__warning");
    expect(screen.getByText("终端 · build-log")).toBeVisible();
    expect(screen.getByText(text, { normalizer: (value) => value }).textContent).toBe(text);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.queryByRole("button", { name: "总是允许" })).toBeNull();
  });

  it("shows an unknown Agent permission mode when the proposal has none", () => {
    const proposal: ActionProposal = {
      ...common, action: "send_to_bot", target: { kind: "bot", id: "bot-1" },
      level: "L3", neverAlwaysAllow: true, params: { text: "Review the build" },
    };
    render(<VoiceActionApprovalCard language="en" proposal={proposal} onApproveOnce={vi.fn()} onReject={vi.fn()} />);
    expect(screen.getByText("Agent permission mode · Unknown")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Always allow" })).toBeNull();
  });

  it("disables both decisions while the host is processing the proposal", () => {
    const onApproveOnce = vi.fn();
    const onReject = vi.fn();
    render(<VoiceActionApprovalCard proposal={createTask} disabled onApproveOnce={onApproveOnce} onReject={onReject} />);
    for (const button of screen.getAllByRole("button")) {
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(onApproveOnce).not.toHaveBeenCalled();
    expect(onReject).not.toHaveBeenCalled();
  });
});
