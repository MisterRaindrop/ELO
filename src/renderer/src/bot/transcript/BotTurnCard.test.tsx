// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentBackendLabel, type AgentActivity, type ExecutionRecord } from "../../../../shared/execution-contracts";
import { BotTurnCard } from "./BotTurnCard";
import { projectBotTurn, type ProjectedBotTurn } from "./bot-turn-projector";

afterEach(cleanup);

function activity(seq: number, overrides: Partial<AgentActivity> = {}): AgentActivity {
  return { seq, at: "", event: "tool_started", kind: "tool", callId: "call-1", tool: "Bash", summary: "运行测试", detail: "/bin/zsh -lc 'npm test'", ...overrides };
}

function project(overrides: Partial<ExecutionRecord> = {}): ProjectedBotTurn {
  const execution: ExecutionRecord = {
    id: "turn-1", botId: "idea", conversationId: "conversation-1", hostId: "moshi-core",
    agent: "codex", target: "Codex · 临时工作区", goal: "检查项目", state: "running",
    acceptance: [], rounds: 1, maxRounds: 30, deadlineAt: "", createdAt: "", updatedAt: "",
    activities: [activity(1)], ...overrides,
  };
  return projectBotTurn({ execution, botName: "idea" });
}

function pendingTurn(): ProjectedBotTurn {
  return project({ activities: [activity(1, { kind: "approval", event: "approval_requested", status: "pending_approval", approvalId: "approval-1" })] });
}

describe("BotTurnCard", () => {
  it.each([["approved_once", "✓ 已允许"], ["auto_approved", "自动允许"]] as const)("retains the %s badge while an approved tool is still running", (approvalDecision, badge) => {
    const turn = project({ activities: [
      activity(1, { kind: "approval", event: "approval_requested", status: "pending_approval", approvalId: "a" }),
      activity(2, { kind: "approval", event: "approval_resolved", status: "running", approvalId: "a", approvalDecision }),
    ] });
    render(<BotTurnCard turn={turn} onDecideApproval={vi.fn()} />);
    expect(screen.getByText(badge)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "运行测试" }).closest("li")).toHaveAttribute("data-status", "running");
    expect(turn.completedCount).toBe(0);
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
  });

  it("renders a single deduplicated header, optional avatar and stop action", () => {
    render(<BotTurnCard turn={project()} avatar={<img alt="idea 头像" src="avatar.png" />} stopAction={<button>停止</button>} />);
    expect(screen.getByRole("article", { name: "idea · Codex · 临时工作区" })).toBeInTheDocument();
    expect(screen.getAllByText("idea · Codex · 临时工作区")).toHaveLength(1);
    expect(screen.queryByText("idea · Codex · Codex · 临时工作区")).not.toBeInTheDocument();
    expect(screen.getByAltText("idea 头像")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "停止" })).toBeInTheDocument();
  });

  it.each([
    ["antigravity", "Antigravity (AGY) · 项目", "idea · Antigravity (AGY) · 项目"],
    ["opencode", "项目", "idea · OpenCode · 项目"],
    ["claude", "Claude Code · 项目", "idea · Claude Code · 项目"],
    ["deepseek", "项目", `idea · ${agentBackendLabel("deepseek")} · 项目`],
  ])("renders a clean %s header", (agent, target, label) => {
    render(<BotTurnCard turn={project({ agent, target })} />);
    expect(screen.getByRole("article", { name: label })).toBeInTheDocument();
  });

  it("keeps raw command/output hidden until the tool row is expanded", () => {
    const turn = project({ activities: [activity(1), activity(2, { event: "tool_completed", status: "done", output: "42 tests passed" })] });
    render(<BotTurnCard turn={turn} />);
    const row = screen.getByRole("button", { name: "运行测试" });
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("/bin/zsh -lc 'npm test'")).not.toBeInTheDocument();
    expect(screen.queryByText("42 tests passed")).not.toBeInTheDocument();
    fireEvent.click(row);
    const drawer = screen.getByRole("region", { name: "运行测试详情" });
    expect(drawer.id).toBe(row.getAttribute("aria-controls"));
    expect(within(drawer).getByText("/bin/zsh -lc 'npm test'")).toBeInTheDocument();
    expect(within(drawer).getByText("42 tests passed")).toBeInTheDocument();
    fireEvent.click(row);
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
  });

  it("keeps one row and its expanded drawer across lifecycle updates", () => {
    const pending = pendingTurn();
    const { rerender } = render(<BotTurnCard turn={pending} />);
    fireEvent.click(screen.getByRole("button", { name: "运行测试" }));
    const done = project({ activities: [
      activity(1, { status: "pending_approval", approvalId: "approval-1" }),
      activity(2, { status: "running", approvalId: "approval-1", approvalDecision: "approved_once" }),
      activity(3, { status: "done", event: "tool_completed", output: "passed" }),
    ] });
    rerender(<BotTurnCard turn={done} />);
    expect(within(screen.getByRole("list", { name: "工具调用" })).getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "运行测试" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("passed")).toBeInTheDocument();
    expect(screen.getByText("✓ 已允许")).toBeInTheDocument();
  });

  it("renders reasoning as a separate collapsed disclosure and never as a tool", () => {
    const turn = project({ activities: [
      activity(1, { kind: "reasoning", callId: "thinking", summary: undefined, detail: "先检查现有代码", output: "先检查现有代码" }),
      activity(2, { kind: undefined, callId: "thinking", summary: undefined, detail: "完成处理 reasoning", event: "PostToolUse" }),
      activity(3, { callId: "real-tool", tool: "Read", summary: "读取配置", detail: "vitest.config.ts" }),
    ] });
    render(<BotTurnCard turn={turn} />);
    const thinking = screen.getByRole("button", { name: "思考摘要" });
    expect(thinking).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("先检查现有代码")).not.toBeInTheDocument();
    expect(screen.queryByText(/完成处理 reasoning/u)).not.toBeInTheDocument();
    const tools = screen.getByRole("list", { name: "工具调用" });
    expect(within(tools).getAllByRole("listitem")).toHaveLength(1);
    expect(tools).not.toHaveTextContent(/思考|reasoning/u);
    fireEvent.click(thinking);
    expect(screen.getByText("先检查现有代码")).toBeInTheDocument();
    fireEvent.click(thinking);
    expect(screen.queryByText("先检查现有代码")).not.toBeInTheDocument();
  });

  it("shows 思考中… while reasoning is active and updates to 思考摘要", () => {
    const running = project({ activities: [activity(1, { kind: "reasoning", summary: undefined, status: "running", detail: "分析项目" })] });
    const { rerender } = render(<BotTurnCard turn={running} />);
    fireEvent.click(screen.getByRole("button", { name: "思考中…" }));
    expect(screen.getByText("分析项目")).toBeInTheDocument();
    rerender(<BotTurnCard turn={{ ...running, reasoning: { active: false, text: "分析项目" } }} />);
    expect(screen.getByRole("button", { name: "思考摘要" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it.each([
    ["允许一次", "allow", "approved_once", "✓ 已允许"],
    ["总是允许", "always", "approved_always", "✓ 已允许（总是）"],
    ["拒绝", "deny", "denied", "✕ 已拒绝"],
  ] as const)("invokes %s inline and replaces its controls with a receipt after resolution", (label, decision, receipt, badge) => {
    const turn = pendingTurn();
    turn.tools[0].approval!.canAlwaysAllow = true;
    const onDecideApproval = vi.fn();
    const { rerender } = render(<BotTurnCard turn={turn} onDecideApproval={onDecideApproval} />);
    const tool = screen.getByRole("button", { name: "运行测试" }).closest("li")!;
    const group = within(tool).getByRole("group", { name: "批准：运行测试" });
    fireEvent.click(within(group).getByRole("button", { name: label }));
    expect(onDecideApproval).toHaveBeenCalledExactlyOnceWith("approval-1", decision);
    // The parent supplies the confirmed receipt; no speculative approval is shown.
    const resolved = project({ activities: [activity(1, {
      event: "approval_resolved", kind: "approval", approvalId: "approval-1", approvalDecision: receipt,
    })] });
    rerender(<BotTurnCard turn={resolved} onDecideApproval={onDecideApproval} />);
    expect(screen.getByText(badge)).toBeInTheDocument();
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.queryByText(/Agent 请求执行/u)).not.toBeInTheDocument();
  });

  it("only offers 总是允许 for explicit capability and actions for an active request", () => {
    const turn = pendingTurn();
    const { rerender } = render(<BotTurnCard turn={turn} onDecideApproval={vi.fn()} />);
    expect(screen.getByRole("button", { name: "允许一次" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "总是允许" })).not.toBeInTheDocument();
    rerender(<BotTurnCard turn={turn} />);
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
    rerender(<BotTurnCard turn={{ ...turn, state: "cancelled", isWaitingApproval: false }} defaultCollapsed={false} onDecideApproval={vi.fn()} />);
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
  });

  it("renders auto-approved receipts without requesting another decision", () => {
    const turn = project({ activities: [activity(1, { approvalId: "p", approvalDecision: "auto_approved", event: "approval_resolved" })] });
    render(<BotTurnCard turn={turn} onDecideApproval={vi.fn()} />);
    expect(screen.getByText("自动允许")).toBeInTheDocument();
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
  });

  it("collapses completed process into a concise count, with reasoning inside", () => {
    const turn = project({ state: "done", activities: [
      activity(0, { kind: "reasoning", summary: undefined, detail: "已检查配置" }),
      ...[1, 2, 3, 4].map((i) => activity(i, { callId: `c${i}`, status: "done", event: "tool_completed", summary: `操作 ${i}`, ...(i === 1 ? { approvalId: "p", approvalDecision: "approved_once" as const } : {}) })),
    ] });
    render(<BotTurnCard turn={turn} />);
    const disclosure = screen.getByRole("button", { name: "已完成 4 项操作 · 1 次批准" });
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "思考摘要" })).not.toBeInTheDocument();
    fireEvent.click(disclosure);
    expect(screen.getAllByRole("listitem")).toHaveLength(4);
    expect(screen.getByRole("button", { name: "思考摘要" })).toBeInTheDocument();
    fireEvent.click(disclosure);
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("honors defaultCollapsed=false and collapses a live process when it finishes", () => {
    const running = project();
    const done = project({ state: "done", activities: [activity(1, { status: "done" })] });
    const { rerender } = render(<BotTurnCard turn={done} defaultCollapsed={false} />);
    expect(screen.getByRole("list")).toBeInTheDocument();
    rerender(<BotTurnCard turn={running} />);
    expect(screen.getByRole("list")).toBeInTheDocument();
    rerender(<BotTurnCard turn={done} />);
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("does not hide pending approvals behind defaultCollapsed", () => {
    render(<BotTurnCard turn={pendingTurn()} defaultCollapsed onDecideApproval={vi.fn()} />);
    expect(screen.getByRole("button", { name: "允许一次" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("等待批准");
  });

  it("uses status-specific icons for running, waiting, finished and failed turns", () => {
    const { container, rerender } = render(<BotTurnCard turn={project()} />);
    expect(container.querySelector(".bot-turn-card__status .bot-turn-card__icon--running")).toBeInTheDocument();
    rerender(<BotTurnCard turn={pendingTurn()} />);
    expect(container.querySelector(".bot-turn-card__status .bot-turn-card__icon--pending_approval")).toBeInTheDocument();
    rerender(<BotTurnCard turn={project({ state: "done" })} />);
    expect(container.querySelector(".bot-turn-card__status .bot-turn-card__icon--done")).toHaveTextContent("✓");
    rerender(<BotTurnCard turn={project({ state: "failed" })} />);
    expect(container.querySelector(".bot-turn-card__status .bot-turn-card__icon--failed")).toHaveTextContent("✗");
  });

  it("resets local disclosure state for a different execution and renders commands as text", () => {
    const turn = project({ activities: [activity(1, { output: '<script>alert("x")</script>' })] });
    const { container, rerender } = render(<BotTurnCard turn={turn} />);
    fireEvent.click(screen.getByRole("button", { name: "运行测试" }));
    expect(screen.getByText('<script>alert("x")</script>')).toBeInTheDocument();
    expect(container.querySelector("script")).not.toBeInTheDocument();
    rerender(<BotTurnCard turn={{ ...turn, id: "another-turn" }} />);
    expect(screen.getByRole("button", { name: "运行测试" })).toHaveAttribute("aria-expanded", "false");
  });

  it("supports an output-only drawer and an empty execution", () => {
    const turn = project({ activities: [activity(1, { detail: undefined, output: "passed" })] });
    const { rerender } = render(<BotTurnCard turn={turn} />);
    fireEvent.click(screen.getByRole("button", { name: "运行测试" }));
    expect(screen.getByText("passed")).toBeInTheDocument();
    expect(screen.queryByLabelText("调用详情")).not.toBeInTheDocument();
    rerender(<BotTurnCard turn={project({ state: "queued", activities: [] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("排队中");
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("folds earlier tool calls while running to keep the card compact, and lets users expand all or collapse the live process", () => {
    const activities = [1, 2, 3, 4, 5, 6].map((i) => activity(i, {
      callId: `c${i}`,
      status: i === 6 ? "running" : "done",
      event: i === 6 ? "tool_started" : "tool_completed",
      summary: `运行命令 ${i}`,
    }));
    const turn = project({ state: "running", activities });
    render(<BotTurnCard turn={turn} />);

    // Only the latest 3 tool rows are shown initially while running.
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: "运行命令 1" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "运行命令 6" })).toBeInTheDocument();

    // Expanding earlier actions reveals all 6 rows.
    const more = screen.getByRole("button", { name: "展开更早的 3 项操作" });
    fireEvent.click(more);
    expect(screen.getAllByRole("listitem")).toHaveLength(6);
    expect(screen.getByRole("button", { name: "运行命令 1" })).toBeInTheDocument();

    // Collapsing back folds the earlier 3 rows again.
    fireEvent.click(screen.getByRole("button", { name: "收起先前操作（共 6 项）" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(3);

    // Clicking the live status disclosure hides the entire detail block while running.
    const statusToggle = screen.getByRole("button", { name: /正在处理… · 6 项操作/u });
    fireEvent.click(statusToggle);
    expect(statusToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("keeps earlier pending-approval rows visible even when earlier completed rows are folded", () => {
    const activities = [
      activity(1, { callId: "c1", kind: "approval", event: "approval_requested", status: "pending_approval", approvalId: "a1", summary: "需要批准的命令" }),
      ...[2, 3, 4, 5].map((i) => activity(i, { callId: `c${i}`, status: "done", event: "tool_completed", summary: `操作 ${i}` })),
    ];
    render(<BotTurnCard turn={project({ state: "running", activities })} onDecideApproval={vi.fn()} />);
    expect(screen.getByRole("button", { name: "需要批准的命令" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "允许一次" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "展开更早的 1 项操作" })).toBeInTheDocument();
  });
});
