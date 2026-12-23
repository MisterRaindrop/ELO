import { describe, expect, it } from "vitest";
import { isReadOnlyResearchIntent, routeIncomingBotMessage, type RouteIncomingBotMessageInput } from "./BotMessageRouter";

const codex = { id: "execution-codex", agent: "codex", state: "running", target: "project" };
const availableAgents: RouteIncomingBotMessageInput["availableAgents"] = [
  { id: "codex", label: "Codex", available: true, enforcesReadOnly: true },
  { id: "claude", label: "Claude Code", available: true, enforcesReadOnly: true },
  { id: "antigravity", label: "Antigravity", available: true, enforcesReadOnly: false },
  { id: "gemini", label: "Gemini", available: true, enforcesReadOnly: false },
  { id: "opencode", label: "OpenCode", available: true, enforcesReadOnly: true },
  { id: "deepseek", label: "DeepSeek", available: true, enforcesReadOnly: true },
];

function route(input: Partial<RouteIncomingBotMessageInput> = {}) {
  return routeIncomingBotMessage({ text: "顺便检查一下超时逻辑", activeExecutions: [codex], availableAgents, ...input });
}

const queuedForCodex = { kind: "queue", executionId: codex.id, targetAgentId: "codex" };

describe("routeIncomingBotMessage", () => {
  it("routes the exact Image 3 phrase to a parallel read-only Claude delegation before the Codex busy queue", () => {
    expect(route({ text: "claude 也同时调研一下" })).toMatchObject({
      kind: "parallel_delegate", targetAgentId: "claude", readOnly: true, reason: expect.any(String),
    });
  });

  it("never falls back to the Codex queue when the requested Claude is unavailable", () => {
    const result = route({
      text: "claude 也同时调研一下",
      availableAgents: availableAgents.map((agent) => agent.id === "claude" ? { ...agent, available: false, reason: "未登录" } : agent),
    });
    expect(result).toEqual({
      kind: "unavailable_agent", targetAgentId: "claude", message: "Claude Code 当前不可用（未登录），未加入当前队列。",
    });
  });

  it("returns an unavailable route when the named agent is absent from the registry", () => {
    expect(route({ text: "claude 也同时调研一下", availableAgents: [] })).toEqual({
      kind: "unavailable_agent", targetAgentId: "claude", message: "Claude Code 当前不可用（未安装或未配置），未加入当前队列。",
    });
  });

  it.each([
    ["让 claude 同时查一下", "claude"],
    ["用 agy 也同时查一下", "antigravity"],
    ["用 agy 并行调研一下", "antigravity"],
    ["also have claude research this", "claude"],
    ["Please also ask CLAUDE CODE to review this", "claude"],
    ["Claude Code 也同时检查一下", "claude"],
    ["请让antigravity并行调研一下", "antigravity"],
    ["gemini 也检查一下", "gemini"],
    ["用 OpenCode 同时审查代码", "opencode"],
    ["请 DeepSeek 顺便对比一下", "deepseek"],
    ["claude 也同时调研一下实现方式", "claude"],
  ])("recognizes the requested agent and research intent in %s", (text, targetAgentId) => {
    expect(route({ text })).toMatchObject({ kind: "parallel_delegate", targetAgentId, readOnly: true });
  });

  it.each(["顺便让 codex 看看", "用 gpt 同时查一下", "CODEX 也并行调研一下"])(
    "routes Codex aliases across agents while Claude is busy: %s", (text) => {
      expect(route({ text, activeExecutions: [{ ...codex, agent: "claude" }] })).toMatchObject({
        kind: "parallel_delegate", targetAgentId: "codex", readOnly: true,
      });
    },
  );

  it("keeps the ordinary follow-up in Codex's queue", () => {
    expect(route({ text: "顺便检查一下超时逻辑" })).toEqual(queuedForCodex);
  });

  it("lets explicit queue mode override natural-language parallel detection even if Claude is unavailable", () => {
    expect(route({ text: "claude 也同时调研一下", deliveryMode: "queue", availableAgents: [] })).toEqual(queuedForCodex);
  });

  it.each([undefined, "auto", "steer", "parallel"] as const)("detects natural parallel research in %s mode", (deliveryMode) => {
    expect(route({ text: "claude 也同时调研一下", deliveryMode })).toMatchObject({
      kind: "parallel_delegate", targetAgentId: "claude", readOnly: true,
    });
  });

  it.each(["waiting_user", "waiting_approval", "waiting_question", "waiting_plan"])(
    "gives an explicit reply to %s priority over parallel, steer and queue modes", (state) => {
      const waiting = { id: "interaction", agent: "claude", state };
      for (const deliveryMode of ["auto", "parallel", "steer", "queue"] as const) {
        expect(route({
          text: "claude 也同时调研一下", replyToExecutionId: waiting.id, deliveryMode, targetAgentId: "claude",
          activeExecutions: [codex, waiting], availableAgents: [],
        })).toEqual({ kind: "reply_interaction", executionId: waiting.id });
      }
    },
  );

  it("does not route a reply to a missing, running or completed execution as an interaction answer", () => {
    expect(route({ replyToExecutionId: "missing" })).toEqual(queuedForCodex);
    expect(route({ replyToExecutionId: codex.id })).toEqual(queuedForCodex);
    expect(route({ replyToExecutionId: "done", activeExecutions: [codex, { ...codex, id: "done", state: "done" }] }))
      .toEqual(queuedForCodex);
  });

  it("honors explicit parallel targeting without requiring a busy execution or natural-language clues", () => {
    expect(route({ text: "research the timeout", deliveryMode: "parallel", targetAgentId: "claude", activeExecutions: [] }))
      .toMatchObject({ kind: "parallel_delegate", targetAgentId: "claude", readOnly: true });
    expect(route({ text: "实现这个功能", deliveryMode: "parallel", targetAgentId: "claude" }))
      .toMatchObject({ kind: "parallel_delegate", targetAgentId: "claude", readOnly: false });
    expect(route({ text: "继续", deliveryMode: "parallel", targetAgentId: "codex" }))
      .toMatchObject({ kind: "parallel_delegate", targetAgentId: "codex", readOnly: false });
  });

  it("does not let a text alias override the explicit parallel target", () => {
    expect(route({ text: "claude 也同时调研一下", deliveryMode: "parallel", targetAgentId: "gemini" }))
      .toMatchObject({ kind: "parallel_delegate", targetAgentId: "gemini", readOnly: true });
  });

  it("handles explicit parallel requests for unavailable agents while idle", () => {
    expect(route({ text: "调研一下", deliveryMode: "parallel", targetAgentId: "claude", activeExecutions: [], availableAgents: [] }))
      .toMatchObject({ kind: "unavailable_agent", targetAgentId: "claude" });
  });

  it("retains plugin agent ids when no built-in display label exists", () => {
    expect(route({ text: "调研一下", deliveryMode: "parallel", targetAgentId: "acp:custom", availableAgents: [] }))
      .toEqual({ kind: "unavailable_agent", targetAgentId: "acp:custom", message: "acp:custom 当前不可用（未安装或未配置），未加入当前队列。" });
  });

  it("steers the selected active execution and otherwise queues for the selected agent", () => {
    const claude = { id: "execution-claude", agent: "claude", state: "running" };
    expect(route({ deliveryMode: "steer" })).toEqual({ kind: "steer", executionId: codex.id, targetAgentId: "codex" });
    expect(route({ deliveryMode: "steer", targetAgentId: "claude", activeExecutions: [codex, claude] }))
      .toEqual({ kind: "steer", executionId: claude.id, targetAgentId: "claude" });
    expect(route({ deliveryMode: "queue", targetAgentId: "claude", activeExecutions: [codex, claude] }))
      .toEqual({ kind: "queue", executionId: claude.id, targetAgentId: "claude" });
    expect(route({ replyToExecutionId: claude.id, activeExecutions: [codex, claude] }))
      .toEqual({ kind: "queue", executionId: claude.id, targetAgentId: "claude" });
  });

  it.each(["waiting_user", "waiting_question", "waiting_plan"])("answers the single %s interaction before queuing for a running parent", (state) => {
    const waiting = { id: "child", agent: "claude", state };
    expect(route({ activeExecutions: [codex, waiting] })).toEqual({ kind: "reply_interaction", executionId: "child" });
    expect(route({ activeExecutions: [codex, waiting], deliveryMode: "queue" })).toEqual(queuedForCodex);
    expect(route({ activeExecutions: [codex, waiting], deliveryMode: "parallel", targetAgentId: "claude" }))
      .toMatchObject({ kind: "parallel_delegate", targetAgentId: "claude" });
  });

  it("does not guess between waiting interactions or treat approval buttons as a typed question", () => {
    expect(route({ activeExecutions: [codex, { ...codex, id: "a", state: "waiting_user" }, { ...codex, id: "b", state: "waiting_plan" }] })).toEqual(queuedForCodex);
    expect(route({ activeExecutions: [codex, { ...codex, id: "approval", state: "waiting_approval" }] })).toEqual(queuedForCodex);
  });

  it.each([undefined, codex.id])("queues ordinary follow-ups to a button-only choice (reply: %s)", (replyToExecutionId) => {
    expect(route({ replyToExecutionId, activeExecutions: [{ ...codex, state: "waiting_user", waitingFor: "choice" }] }))
      .toEqual(queuedForCodex);
  });

  it("answers a typed question even when another execution has a button-only choice open", () => {
    expect(route({ activeExecutions: [
      { ...codex, state: "waiting_user", waitingFor: "choice" },
      { id: "question", agent: "claude", state: "waiting_user", waitingFor: "question" },
    ] })).toEqual({ kind: "reply_interaction", executionId: "question" });
  });

  it.each(["queued", "understanding", "running", "busy", "reconnecting", "verifying", "waiting_approval"])(
    "queues a follow-up while the execution is %s", (state) => {
      expect(route({ activeExecutions: [{ ...codex, state }] })).toEqual(queuedForCodex);
    },
  );

  it.each(["done", "failed", "cancelled", "idle", "unknown"])("ignores inactive executions in state %s", (state) => {
    expect(route({ activeExecutions: [{ ...codex, state }] })).toEqual({ kind: "direct" });
    expect(route({ deliveryMode: "steer", activeExecutions: [{ ...codex, state }] })).toEqual({ kind: "direct" });
  });

  it.each([undefined, "auto", "queue", "steer", "parallel"] as const)("routes idle messages directly in %s mode", (deliveryMode) => {
    expect(route({ activeExecutions: [], deliveryMode })).toEqual({ kind: "direct" });
    expect(route({ text: "claude 也同时调研一下", activeExecutions: [], deliveryMode })).toEqual({ kind: "direct" });
  });

  it.each([
    "codex 也同时调研一下", "gpt 也同时查一下", // The aliases refer to the already busy agent.
    "claude 调研一下", // No parallel intent.
    "claude 也同时修复这个问题", // Implicit delegation is limited to research/inspection.
    "claudes 也同时调研一下", "my_claude 也同时调研一下", "claude2 也同时调研一下",
    "legacy 也同时调研一下", "deepseeker 也同时调研一下", "gptx 也同时调研一下",
    "顺便检查 claude 的日志", "同时调研 claude 与 codex 的差异", // Mentions are not delegation commands.
    "claude 的并行调研能力怎么样", "研究 claude。顺便检查一下超时逻辑",
    "不要让 claude 同时调研一下", "不用 claude 也同时查一下", "claude 不用同时查一下",
    "also do not have claude research this",
  ])("does not infer cross-agent delegation from %s", (text) => {
    expect(route({ text })).toEqual(queuedForCodex);
  });

  it("preserves read-only research intent even for providers that cannot enforce it themselves", () => {
    expect(route({ text: "用 agy 也同时查一下" })).toMatchObject({
      kind: "parallel_delegate", targetAgentId: "antigravity", readOnly: true,
    });
  });

  it("is deterministic and leaves the caller's execution and agent snapshots untouched", () => {
    const input = Object.freeze({
      text: "claude 也同时调研一下",
      activeExecutions: Object.freeze([Object.freeze({ ...codex })]),
      availableAgents: Object.freeze(availableAgents.map((agent) => Object.freeze({ ...agent }))),
    });
    const first = routeIncomingBotMessage(input);
    expect(routeIncomingBotMessage(input)).toEqual(first);
    expect(routeIncomingBotMessage(input)).toEqual(first);
  });
});

describe("isReadOnlyResearchIntent", () => {
  it.each([
    "调研一下", "检查超时逻辑", "review this", "survey the options", "check the logs", "inspect the code",
    "audit the changes", "also have claude research this", "只读看看", "read-only investigation",
    "review this, do not modify files", "调研一下，不要修改代码", "调研实现方式", "检查修复方案", "review how to modify the code",
  ])("defaults research and inspection to read-only: %s", (text) => {
    expect(isReadOnlyResearchIntent(text)).toBe(true);
  });

  it.each(["实现这个功能", "修复超时问题", "implement this", "fix the timeout", "review and modify the code", "检查后修复错误", "继续"])(
    "does not mark a write request as read-only: %s", (text) => {
      expect(isReadOnlyResearchIntent(text)).toBe(false);
    },
  );
});
