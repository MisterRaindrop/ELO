// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotMessageRecord, NativeAgentQuestion } from "../../../shared/bot-contracts";
import type { ExecutionRecord } from "../../../shared/execution-contracts";
import { ExecutionStrip, MessageActions } from "./ExecutionViews";

afterEach(cleanup);

const waiting: ExecutionRecord = {
  id: "e1", botId: "b", conversationId: "c", hostId: "moshi-core", target: "Codex · repo", goal: "g", state: "waiting_user", waitingFor: "question",
  acceptance: [], rounds: 1, maxRounds: 30, deadlineAt: "", createdAt: "", updatedAt: "", transport: "native", sessionIsolation: "independent",
};

function card(questions: NativeAgentQuestion[], onAnswerNative = vi.fn()) {
  const message: BotMessageRecord = {
    id: "m1", conversationId: "c", sender: "bot", senderBotId: "b", text: "请选择", createdAt: "",
    meta: { kind: "question", executionId: "e1", native: questions, source: "agent" },
  };
  render(<MessageActions message={message} latest executions={[waiting]} approvals={[]} onConfirmPlan={vi.fn()} onCancel={vi.fn()} onDecide={vi.fn()}
    onReply={vi.fn()} onConfirmDone={vi.fn()} onAnswerNative={onAnswerNative} onChoose={vi.fn()} />);
  return onAnswerNative;
}

describe("native question card", () => {
  it("offers single-choice questions as radio buttons and submits one answer", () => {
    const submit = card([{ id: "q", header: "方向", question: "先做哪个？", options: [{ label: "修复" }, { label: "重构", description: "改动大" }], allowOther: true }]);
    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(2);
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.getByText("先做哪个？")).toBeTruthy();
    fireEvent.click(radios[0]);
    fireEvent.click(radios[1]);
    fireEvent.click(screen.getByRole("button", { name: "提交选择" }));
    expect(submit).toHaveBeenCalledWith("e1", { q: ["重构"] });
  });

  it("lets a typed answer replace the picked option of a single-choice question", () => {
    const submit = card([{ id: "q", header: "方向", question: "先做哪个？", options: [{ label: "修复" }], allowOther: true }]);
    fireEvent.click(screen.getByRole("radio"));
    fireEvent.change(screen.getByPlaceholderText("其他答案"), { target: { value: "都不做" } });
    fireEvent.click(screen.getByRole("button", { name: "提交选择" }));
    expect(submit).toHaveBeenCalledWith("e1", { q: ["都不做"] });
  });

  it("offers multi-select questions as checkboxes and submits every pick", () => {
    const submit = card([{ id: "q", header: "模块", question: "处理哪些？", options: [{ label: "前端" }, { label: "后端" }], multiSelect: true }]);
    expect(screen.getByText("（可多选）")).toBeTruthy();
    for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box);
    fireEvent.click(screen.getByRole("button", { name: "提交选择" }));
    expect(submit).toHaveBeenCalledWith("e1", { q: ["前端", "后端"] });
  });

  it("masks secret answers", () => {
    card([{ id: "token", header: "令牌", question: "输入令牌", options: [], secret: true }]);
    expect(screen.getByPlaceholderText("输入答案").getAttribute("type")).toBe("password");
  });
});

describe("execution strip", () => {
  it("labels a legacy tmux takeover as a shared session, and a native one as nothing special", () => {
    render(<ExecutionStrip executions={[
      { ...waiting, id: "legacy", target: "build-demo", transport: "tmux", sessionIsolation: "shared_legacy", state: "running", waitingFor: undefined },
      { ...waiting, id: "native", state: "running", waitingFor: undefined },
    ]} onPause={vi.fn()} onResume={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getAllByText(/共享旧版会话/u)).toHaveLength(1);
  });
});
