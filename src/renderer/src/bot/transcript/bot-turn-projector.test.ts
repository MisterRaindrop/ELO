import { describe, expect, it } from "vitest";
import { agentBackendLabel, type AgentActivity, type ApprovalRecord, type ExecutionRecord } from "../../../../shared/execution-contracts";
import { projectBotTurn } from "./bot-turn-projector";

function execution(overrides: Partial<ExecutionRecord> = {}): ExecutionRecord {
  return {
    id: "turn-1", botId: "idea", conversationId: "conversation-1", hostId: "moshi-core",
    agent: "codex", target: "Codex · 临时工作区", goal: "检查项目", state: "running",
    acceptance: [], rounds: 1, maxRounds: 30, deadlineAt: "", createdAt: "", updatedAt: "",
    ...overrides,
  };
}

function activity(seq: number, overrides: Partial<AgentActivity> = {}): AgentActivity {
  return { seq, event: "tool_started", at: "2026-11-30T12:00:00Z", ...overrides };
}

function approval(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return { id: "approval-1", executionId: "turn-1", command: "/bin/zsh -lc 'npm test'", risk: "low", requestedAt: "", ...overrides };
}

describe("projectBotTurn headers", () => {
  it("deduplicates the exact Image 2 header and repeated leading labels", () => {
    const project = (target: string) => projectBotTurn({ execution: execution({ target }), botName: "idea" });
    expect(project("Codex · 临时工作区").header).toBe("idea · Codex · 临时工作区");
    expect(project("Codex · Codex · 临时工作区").header).toBe("idea · Codex · 临时工作区");
    expect(project("Codex").header).toBe("idea · Codex");
    expect(project("  codex  · 临时工作区  ").header).toBe("idea · Codex · 临时工作区");
  });

  it.each([
    ["antigravity", "Antigravity (AGY) · 临时工作区", "idea · Antigravity (AGY) · 临时工作区"],
    ["opencode", "OpenCode · 项目", "idea · OpenCode · 项目"],
    ["claude", "Claude Code · 项目", "idea · Claude Code · 项目"],
    ["deepseek", "项目", `idea · ${agentBackendLabel("deepseek")} · 项目`],
    ["acp:custom", "项目", "idea · acp:custom · 项目"],
  ])("uses the shared label for %s and preserves decorated targets", (agent, target, header) => {
    const turn = projectBotTurn({ execution: execution({ agent, target }), botName: "idea" });
    expect(turn.agentLabel).toBe(agentBackendLabel(agent));
    expect(turn.header).toBe(header);
  });

  it("handles missing labels without empty separators or stripping a workspace prefix", () => {
    expect(projectBotTurn({ execution: execution({ agent: undefined, target: "项目" }) }).header).toBe("Agent · 项目");
    expect(projectBotTurn({ execution: execution({ target: "" }), botName: "  " }).header).toBe("Codex");
    expect(projectBotTurn({ execution: execution({ target: "CodexProject" }) }).header).toBe("Codex · CodexProject");
  });
});

describe("single-row tool projection", () => {
  it.each(["approved_once", "approved_always", "auto_approved"] as const)("keeps a %s tool running between approval and its actual completion", (approvalDecision) => {
    const events = [
      activity(1, { kind: "approval", callId: "call", approvalId: "a", event: "approval_requested", status: "pending_approval", tool: "Bash" }),
      activity(2, { kind: "approval", callId: "call", approvalId: "a", event: "approval_resolved", status: "running", approvalDecision }),
    ];
    const pending = projectBotTurn({ execution: execution({ activities: events }) });
    expect(pending.tools).toEqual([expect.objectContaining({ status: "running", approval: expect.objectContaining({ decision: approvalDecision }) })]);
    expect(pending.completedCount).toBe(0);
    expect(pending.isWaitingApproval).toBe(false);
    // Older persisted receipts used "done"; approval alone still cannot complete a tool.
    expect(projectBotTurn({ execution: execution({ activities: [events[0], { ...events[1], status: "done" }] }) }).completedCount).toBe(0);
    for (const [event, status] of [["tool_completed", "done"], ["tool_failed", "failed"]] as const) {
      const finished = projectBotTurn({ execution: execution({ activities: [...events, activity(3, { callId: "call", event, status })] }) });
      expect(finished.tools).toHaveLength(1);
      expect(finished.tools[0]).toMatchObject({ status, approval: { decision: approvalDecision } });
      expect(finished.completedCount).toBe(status === "done" ? 1 : 0);
    }
  });

  it("updates pending_approval -> running -> done in place for one callId", () => {
    const events = [
      activity(1, { kind: "approval", callId: "call-1", approvalId: "approval-1", event: "approval_requested", status: "pending_approval", tool: "Bash", summary: "运行测试", detail: "/bin/zsh -lc 'npm test'" }),
      activity(2, { kind: "tool", callId: "call-1", status: "running", tool: "Bash", detail: "/bin/zsh -lc 'npm test'" }),
      activity(3, { kind: "approval", callId: "call-1", approvalId: "approval-1", event: "approval_resolved", approvalDecision: "approved_once" }),
      activity(4, { kind: "tool", callId: "call-1", event: "tool_completed", status: "done", detail: "完成处理 Bash", output: "42 tests passed" }),
    ];
    for (const [length, status] of [[1, "pending_approval"], [2, "running"], [4, "done"]] as const) {
      const turn = projectBotTurn({ execution: execution({ activities: events.slice(0, length) }) });
      expect(turn.tools).toHaveLength(1);
      expect(turn.tools[0]).toMatchObject({ id: "call-1", tool: "Bash", summary: "运行测试", status, rawDetail: "/bin/zsh -lc 'npm test'" });
    }
    const turn = projectBotTurn({ execution: execution({ state: "done", activities: events }) });
    expect(turn.tools[0]).toMatchObject({ output: "42 tests passed", approval: { id: "approval-1", decision: "approved_once" } });
    expect(turn.completedCount).toBe(1);
    expect(turn.approvalCount).toBe(1);
    expect(turn.statusText).toBe("已完成 1 项操作 · 1 次批准");
  });

  it("keeps distinct callIds separate even when their commands are identical", () => {
    const turn = projectBotTurn({ execution: execution({ activities: [
      activity(1, { callId: "first", detail: "npm test" }), activity(2, { callId: "second", detail: "npm test" }),
      activity(3, { callId: "first", event: "tool_completed" }),
    ] }) });
    expect(turn.tools.map(({ id, status }) => [id, status])).toEqual([["first", "done"], ["second", "running"]]);
  });

  it("keeps legacy events separate, removes shell wrappers in summaries, and retains raw evidence", () => {
    const commands = ["/bin/zsh -lc 'npm test'", 'bash -lc "git status --short"', "/bin/bash -lc 'pwd'", "Bash · /bin/zsh -lc 'ls src'"];
    const turn = projectBotTurn({ execution: execution({ activities: commands.map((detail, i) => activity(i, { event: i === 0 ? "PermissionRequest" : "PostToolUse", detail })) }) });
    expect(turn.tools).toHaveLength(4);
    expect(new Set(turn.tools.map((row) => row.id)).size).toBe(4);
    expect(turn.tools.map((row) => row.summary)).toEqual(["npm test", "git status --short", "pwd", "ls src"]);
    expect(turn.tools.map((row) => row.rawDetail)).toEqual(commands);
  });

  it.each([
    ["PreToolUse", "running"], ["PostToolUse", "done"], ["PostToolUseFailure", "failed"],
    ["PermissionRequest", "pending_approval"], ["tool_failed", "failed"], ["tool_cancelled", "cancelled"], ["blocked", "failed"],
  ])("understands legacy/native lifecycle %s", (event, status) => {
    const turn = projectBotTurn({ execution: execution({ activities: [activity(1, { event, detail: "npm test" })] }) });
    expect(turn.tools[0].status).toBe(status);
  });

  it("preserves failure output and does not reopen a finished call for a late receipt", () => {
    const turn = projectBotTurn({ execution: execution({ activities: [
      activity(1, { callId: "c", tool: "Bash", detail: "npm test" }),
      activity(2, { callId: "c", event: "tool_failed", output: "exit 1" }),
      activity(3, { callId: "c", kind: "approval", event: "approval_resolved", approvalId: "a", approvalDecision: "auto_approved" }),
    ] }) });
    expect(turn.tools).toHaveLength(1);
    expect(turn.tools[0]).toMatchObject({ status: "failed", rawDetail: "npm test", output: "exit 1", approval: { decision: "auto_approved" } });
    expect(turn.completedCount).toBe(0);
  });

  it("does not turn execution status or unrelated error events into tool rows", () => {
    const turn = projectBotTurn({ execution: execution({ activities: [
      activity(1, { event: "turn_started" }), activity(2, { kind: "status", event: "tool_started", callId: "status" }),
      activity(3, { kind: "error", event: "error", detail: "Connection lost" }),
      activity(4, { kind: "error", event: "error", callId: "actual-tool", output: "error" }),
    ] }) });
    expect(turn.tools).toHaveLength(1);
    expect(turn.tools[0]).toMatchObject({ id: "actual-tool", status: "failed" });
  });

  it("bounds multiline display summaries without shortening raw commands", () => {
    const detail = `/bin/zsh -lc '${"echo example\n".repeat(50)}'`;
    const row = projectBotTurn({ execution: execution({ activities: [activity(1, { detail })] }) }).tools[0];
    expect(row.summary.length).toBeLessThanOrEqual(140);
    expect(row.summary).not.toMatch(/\n|\/bin\/zsh/u);
    expect(row.rawDetail).toBe(detail);
  });

  it("removes legacy lifecycle boilerplate even when tool metadata is absent", () => {
    const turn = projectBotTurn({ execution: execution({ activities: [activity(1, { event: "PostToolUse", detail: "完成处理 Bash" })] }) });
    expect(turn.tools[0]).toMatchObject({ tool: "Bash", summary: "Bash", rawDetail: "", status: "done" });
  });
});

describe("reasoning projection", () => {
  it("separates explicit and legacy reasoning, including misleading tool events", () => {
    const turn = projectBotTurn({ execution: execution({ activities: [
      activity(1, { kind: "reasoning", status: "running", detail: "先检查测试配置" }),
      activity(2, { event: "PreToolUse", callId: "thinking", detail: "正在处理 reasoning" }),
      activity(3, { event: "PostToolUse", callId: "thinking", detail: "完成处理 reasoning" }),
      activity(4, { callId: "real-tool", tool: "Read", summary: "读取配置", detail: "vitest.config.ts" }),
    ] }) });
    expect(turn.reasoning).toEqual({ active: false, text: "先检查测试配置" });
    expect(turn.tools).toHaveLength(1);
    expect(turn.tools[0].id).toBe("real-tool");
    expect(JSON.stringify(turn.tools)).not.toContain("reasoning");
  });

  it("handles legacy case/spacing, native reasoning, and cumulative summaries", () => {
    const turn = projectBotTurn({ execution: execution({ activities: [
      activity(1, { event: "reasoning", output: "检查项目" }),
      activity(2, { kind: "reasoning", output: "检查项目配置" }),
      activity(3, { detail: "  正在处理  REASONING  " }),
    ] }) });
    expect(turn.reasoning).toEqual({ active: true, text: "检查项目配置" });
    expect(turn.tools).toEqual([]);
  });

  it.each(["done", "failed", "cancelled", "waiting_approval"] as const)("does not keep thinking active when %s", (state) => {
    const turn = projectBotTurn({ execution: execution({ state, activities: [activity(1, { kind: "reasoning", detail: "分析配置", status: "running" })] }) });
    expect(turn.reasoning).toEqual({ active: false, text: "分析配置" });
  });
});

describe("inline approval projection", () => {
  it("attaches a pending record to its explicitly linked call without an extra row", () => {
    const turn = projectBotTurn({ execution: execution({ activities: [activity(1, { kind: "approval", callId: "c", approvalId: "approval-1", summary: "运行测试" })] }), pendingApprovals: [approval()] });
    expect(turn.tools).toHaveLength(1);
    expect(turn.tools[0]).toMatchObject({ id: "c", summary: "运行测试", rawDetail: approval().command, approval: { id: "approval-1", command: approval().command } });
    expect(turn.isWaitingApproval).toBe(true);
    expect(turn.isRunning).toBe(false);
    expect(turn.approvalCount).toBe(1);
  });

  it("can attach an unambiguous command match, but never guesses between identical calls", () => {
    const events = [activity(1, { callId: "first", detail: "npm test" })];
    const single = projectBotTurn({ execution: execution({ activities: events }), pendingApprovals: [approval()] });
    expect(single.tools).toHaveLength(1);
    expect(single.tools[0].approval?.id).toBe("approval-1");
    const ambiguous = projectBotTurn({ execution: execution({ activities: [...events, activity(2, { callId: "second", detail: "npm test" })] }), pendingApprovals: [approval()] });
    expect(ambiguous.tools).toHaveLength(3);
    expect(ambiguous.tools[0].approval).toBeUndefined();
    expect(ambiguous.tools[2].status).toBe("pending_approval");
  });

  it("matches full commands rather than truncated summaries or whitespace inside quoted arguments", () => {
    const common = `echo ${"x".repeat(150)}`;
    for (const [detail, command] of [[`${common} first`, `${common} second`], ["echo 'a  b'", "echo 'a b'"]]) {
      const turn = projectBotTurn({ execution: execution({ activities: [activity(1, { callId: "c", detail })] }), pendingApprovals: [approval({ command })] });
      expect(turn.tools).toHaveLength(2);
      expect(turn.tools[0].approval).toBeUndefined();
      expect(turn.tools[1].approval?.command).toBe(command);
    }
  });

  it("preserves the actual pending command in the drawer even when the activity only has a title", () => {
    const turn = projectBotTurn({ execution: execution({ activities: [activity(1, { callId: "c", approvalId: "approval-1", detail: "请求运行测试", summary: "运行测试" })] }), pendingApprovals: [approval()] });
    expect(turn.tools).toHaveLength(1);
    expect(turn.tools[0].rawDetail).toBe(`请求运行测试\n\n${approval().command}`);
  });

  it("creates an inline approval row before any tool event and deduplicates repeated records", () => {
    const pending = { ...approval(), canAlwaysAllow: true };
    const turn = projectBotTurn({ execution: execution(), pendingApprovals: [pending, pending] });
    expect(turn.tools).toHaveLength(1);
    expect(turn.tools[0]).toMatchObject({ summary: "npm test", status: "pending_approval", approval: { id: "approval-1", canAlwaysAllow: true } });
    expect(turn.statusText).toBe("等待批准");
  });

  it("ignores other executions, resolved records, and terminal stale requests", () => {
    expect(projectBotTurn({ execution: execution(), pendingApprovals: [approval({ executionId: "other" }), approval({ decision: "approved" }), approval({ decision: "denied" })] }).tools).toEqual([]);
    const turn = projectBotTurn({ execution: execution({ state: "cancelled" }), pendingApprovals: [approval()] });
    expect(turn.tools).toEqual([]);
    expect(turn.isWaitingApproval).toBe(false);
    expect(turn.isRunning).toBe(false);
  });

  it.each(["approved_once", "approved_always", "denied", "auto_approved"] as const)("keeps %s receipts inline and ignores a stale pending snapshot", (approvalDecision) => {
    const turn = projectBotTurn({ execution: execution({ activities: [
      activity(1, { callId: "c", event: "approval_requested", approvalId: "approval-1", detail: "npm test" }),
      activity(2, { callId: "c", event: "approval_resolved", approvalId: "approval-1", approvalDecision }),
    ] }), pendingApprovals: [approval()] });
    expect(turn.tools).toHaveLength(1);
    expect(turn.tools[0].approval?.decision).toBe(approvalDecision);
    expect(turn.tools[0].status).toBe(approvalDecision === "denied" ? "cancelled" : "running");
    expect(turn.isWaitingApproval).toBe(false);
  });

  it("counts distinct calls and approvals independently of the number of lifecycle events", () => {
    const turn = projectBotTurn({ execution: execution({ state: "done", activities: [
      activity(1, { callId: "a", approvalId: "p", event: "approval_requested" }),
      activity(2, { callId: "a", approvalId: "p", approvalDecision: "approved_once", event: "approval_resolved" }),
      activity(3, { callId: "a", event: "tool_completed" }),
      activity(4, { callId: "b", event: "tool_completed" }),
      activity(5, { callId: "c", event: "tool_failed" }),
    ] }) });
    expect(turn.completedCount).toBe(2);
    expect(turn.approvalCount).toBe(1);
    expect(turn.isRunning).toBe(false);
    expect(turn.isWaitingApproval).toBe(false);
  });

  it("counts multiple approval requests on one call while retaining a single tool row", () => {
    const turn = projectBotTurn({ execution: execution({ activities: [
      activity(1, { callId: "c", event: "approval_resolved", approvalId: "first", approvalDecision: "approved_once" }),
      activity(2, { callId: "c", event: "approval_requested", approvalId: "second" }),
    ] }) });
    expect(turn.tools).toHaveLength(1);
    expect(turn.tools[0].approval).toMatchObject({ id: "second" });
    expect(turn.tools[0].approval?.decision).toBeUndefined();
    expect(turn.approvalCount).toBe(2);
  });
});

describe("pure projection and execution state", () => {
  it("orders by sequence without mutating frozen input or sharing mutable output", () => {
    const first = Object.freeze(activity(1, { callId: "c", detail: "npm test" }));
    const last = Object.freeze(activity(2, { callId: "c", event: "tool_completed", output: "passed" }));
    const record = execution({ activities: [last, first] });
    Object.freeze(record.activities);
    Object.freeze(record);
    const input = { execution: record };
    const one = projectBotTurn(input);
    const two = projectBotTurn(input);
    expect(one).toEqual(two);
    expect(one.tools[0].status).toBe("done");
    one.tools[0].summary = "changed";
    expect(two.tools[0].summary).toBe("npm test");
    expect(record.activities).toEqual([last, first]);
  });

  it.each([
    ["queued", false, "排队中"], ["understanding", true, "正在理解任务…"], ["running", true, "正在处理…"],
    ["reconnecting", true, "正在重新连接…"], ["verifying", true, "正在验证…"],
    ["waiting_user", false, "等待你的回复"], ["failed", false, "执行失败"], ["cancelled", false, "已取消"],
  ] as const)("projects %s state", (state, isRunning, statusText) => {
    expect(projectBotTurn({ execution: execution({ state }) })).toMatchObject({ isRunning, statusText, isWaitingApproval: false });
  });
});
