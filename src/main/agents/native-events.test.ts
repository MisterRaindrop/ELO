import { describe, expect, it } from "vitest";
import { claudeRuntimeEvent, claudeRuntimeEvents, codexRuntimeEvent } from "./native-events";

describe("Codex runtime events", () => {
  it.each(["item/started", "item/completed"])("separates reasoning and messages from tools on %s", (method) => {
    const event = codexRuntimeEvent(method, { threadId: "thread", turnId: "turn", item: { id: "r1", type: "reasoning", summary: ["先查看实现", { type: "summary_text", text: "再运行测试" }] } });
    expect(event).toMatchObject({ type: "reasoning", title: "思考摘要", detail: "先查看实现\n再运行测试", data: { callId: "r1", kind: "reasoning", status: method === "item/started" ? "running" : "done" } });
    for (const type of ["agentMessage", "userMessage", "plan", "contextCompaction", "enteredReviewMode", "unknown"]) {
      expect(codexRuntimeEvent(method, { item: { id: "message", type, text: "hello" } })).toBeUndefined();
    }
  });

  it("emits completed commentary agentMessage as a status message event without emitting final_answer", () => {
    expect(codexRuntimeEvent("item/completed", {
      threadId: "thread", turnId: "turn",
      item: { id: "m1", type: "agentMessage", phase: "commentary", text: "我先核对审核记录。" },
    })).toMatchObject({
      source: "codex",
      type: "message",
      title: "过程播报",
      detail: "我先核对审核记录。",
      data: { threadId: "thread", turnId: "turn", itemId: "m1", phase: "commentary", kind: "status" },
    });
    expect(codexRuntimeEvent("item/started", {
      threadId: "thread", turnId: "turn",
      item: { id: "m1", type: "agentMessage", phase: "commentary", text: "我先核对审核记录。" },
    })).toBeUndefined();
    expect(codexRuntimeEvent("item/completed", {
      threadId: "thread", turnId: "turn",
      item: { id: "m2", type: "agentMessage", phase: "final_answer", text: "审核完成。" },
    })).toBeUndefined();
    expect(codexRuntimeEvent("item/completed", {
      threadId: "thread", turnId: "turn",
      item: { id: "m3", type: "agentMessage", phase: "commentary", text: "   " },
    })).toBeUndefined();
  });

  it("emits visible reasoning deltas and tolerates empty summaries", () => {
    expect(codexRuntimeEvent("item/reasoning/summaryTextDelta", { threadId: "thread", itemId: "r1", delta: "检查事件" })).toMatchObject({
      type: "reasoning", detail: "检查事件", data: { callId: "r1", kind: "reasoning", status: "running" },
    });
    expect(codexRuntimeEvent("item/reasoning/summaryTextDelta", { itemId: "r1", delta: "" })).toBeUndefined();
    expect(codexRuntimeEvent("item/started", { item: { id: "r1", type: "reasoning", summary: [] } })).toMatchObject({ type: "reasoning", detail: "正在思考" });
  });

  it.each(["item/started", "item/completed"])("normalizes real commands on %s", (method) => {
    expect(codexRuntimeEvent(method, { threadId: "thread", item: { id: "c1", type: "commandExecution", command: "/bin/zsh -lc 'cat /Users/dev/.agents/SKILL.md'", aggregatedOutput: "ok" } })).toMatchObject({
      type: method === "item/started" ? "tool_started" : "tool_completed", detail: "读取 SKILL.md",
      data: { callId: "c1", tool: "commandExecution", summary: "读取 SKILL.md", rawDetail: "cat /Users/dev/.agents/SKILL.md", kind: "tool", status: method === "item/started" ? "running" : "done", output: "ok" },
    });
  });

  it.each([
    [{ type: "fileChange", changes: [{ path: "src/BotWorkspace.tsx", kind: "update" }] }, "fileChange", "编辑 BotWorkspace.tsx"],
    [{ type: "mcpToolCall", server: "filesystem", tool: "Read", arguments: { file_path: "/tmp/SKILL.md" } }, "Read", "读取 SKILL.md"],
    [{ type: "dynamicToolCall", tool: "exec_command", arguments: { command: ["bash", "-lc", "npm test"] } }, "exec_command", "运行 npm test"],
    [{ type: "webSearch", action: { query: "Orca" } }, "webSearch", "搜索网页 “Orca”"],
  ])("summarizes real tool items: %j", (item, tool, summary) => {
    expect(codexRuntimeEvent("item/started", { item: { id: "tool", ...item } })).toMatchObject({ type: "tool_started", data: { callId: "tool", tool, summary, kind: "tool" } });
  });

  it.each([{ exitCode: 1 }, { status: "failed" }, { status: "declined" }, { error: { message: "failed" } }])("keeps failed calls linked as tool results: %j", (failure) => {
    expect(codexRuntimeEvent("item/completed", { item: { id: "c1", type: "commandExecution", command: "npm test", ...failure } })).toMatchObject({ type: "tool_completed", data: { callId: "c1", status: "failed" } });
  });

  it("links command approvals to the exact tool call", () => {
    expect(codexRuntimeEvent("item/commandExecution/requestApproval", { itemId: "c1", command: ["/bin/bash", "-lc", "git status"] })).toMatchObject({
      type: "approval_requested", data: { callId: "c1", tool: "commandExecution", summary: "运行 git status", rawDetail: "git status", kind: "approval", status: "pending_approval" },
    });
  });
});

describe("Claude runtime events", () => {
  const assistant = { type: "assistant", uuid: "a1", session_id: "session", message: { id: "m1", content: [
    { type: "thinking", id: "r1", thinking: "先检查工具事件" },
    { type: "tool_use", id: "t1", name: "Bash", input: { command: "/bin/zsh -lc 'cat /Users/dev/.agents/SKILL.md'" } },
    { type: "thinking", thinking: "再检查工作区" },
    { type: "tool_use", id: "t2", name: "Edit", input: { file_path: "src/BotWorkspace.tsx" } },
    { type: "text", text: "正在处理" },
    { type: "text", text: "两个工具" },
  ] } };

  it("emits every thinking, tool, and text block in order with stable IDs", () => {
    const events = claudeRuntimeEvents(assistant);
    expect(events.map((event) => event.type)).toEqual(["reasoning", "tool_started", "reasoning", "tool_started", "message", "message"]);
    expect(events[0]).toMatchObject({ detail: "先检查工具事件", data: { callId: "r1", kind: "reasoning", status: "done" } });
    expect(events[1]).toMatchObject({ detail: "读取 SKILL.md", data: { callId: "t1", tool: "Bash", summary: "读取 SKILL.md", rawDetail: "cat /Users/dev/.agents/SKILL.md", kind: "tool", status: "running" } });
    expect(events[2].data?.callId).toBe("m1:reasoning:2");
    expect(events[3]).toMatchObject({ data: { callId: "t2", tool: "Edit", summary: "编辑 BotWorkspace.tsx" } });
    expect(claudeRuntimeEvents(assistant)).toEqual(events);
    expect(claudeRuntimeEvent(assistant)).toEqual(events[0]);
  });

  it("emits every tool result with matching IDs, failures, and clipped textual output", () => {
    const events = claudeRuntimeEvents({ type: "user", tool_use_result: { duplicate: "ignore" }, message: { content: [
      { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "read ok" }, { type: "image", source: { data: "secret-base64" } }, { type: "text", text: "next" }] },
      { type: "tool_result", tool_use_id: "t2", is_error: true, content: "failed ".repeat(300) },
    ] } });
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ type: "tool_completed", detail: "read ok\nnext", data: { callId: "t1", kind: "tool", status: "done", isError: false, output: "read ok\nnext" } });
    expect(events[1]).toMatchObject({ type: "tool_completed", data: { callId: "t2", status: "failed", isError: true } });
    expect(String(events[1].data?.output)).toHaveLength(1_000);
    expect(JSON.stringify(events)).not.toContain("secret-base64");
  });

  it("skips malformed, empty, and redacted thinking blocks", () => {
    expect(claudeRuntimeEvents({ type: "assistant", message: { content: [null, 3, { type: "thinking" }, { type: "thinking", thinking: "  " }, { type: "redacted_thinking", data: "opaque" }] } })).toEqual([]);
    expect(claudeRuntimeEvent({ type: "unknown" })).toBeUndefined();
    expect(claudeRuntimeEvents({ type: "assistant", message: { content: "text" } })).toEqual([]);
  });

  it("does not report CLI initialization as turn progress", () => {
    const init = { type: "system", subtype: "init", session_id: "session" };
    expect(claudeRuntimeEvents(init)).toEqual([]);
    expect(claudeRuntimeEvent(init)).toBeUndefined();
  });

  it("keeps lifecycle, tool progress, and older SDK results compatible", () => {
    expect(claudeRuntimeEvents({ type: "result", is_error: true, result: "failed" })[0].type).toBe("error");
    expect(claudeRuntimeEvents({ type: "result", result: "done" })[0].type).toBe("turn_completed");
    expect(claudeRuntimeEvents({ type: "tool_progress", tool_name: "Bash", tool_use_id: "t1", elapsed_time_seconds: 2.2 })[0]).toMatchObject({ type: "tool_started", data: { callId: "t1", tool: "Bash", kind: "tool", status: "running" } });
    expect(claudeRuntimeEvents({ type: "user", tool_use_id: "t1", tool_use_result: { output: "done" } })[0]).toMatchObject({ type: "tool_completed", data: { callId: "t1", status: "done" } });
  });

  it("ignores Claude read-only sandbox cwd-* wrapper noise without hiding real errors", () => {
    const okMsg = {
      type: "user",
      message: {
        content: [{
          type: "tool_result",
          tool_use_id: "t-ok",
          is_error: true,
          content: `Exit code 1\n${"{\"name\":\"moshi-hub\"}\n".repeat(80)}zsh:1: operation not permitted: /tmp/claude-501/cwd-abcd`,
        }],
      },
    };
    expect(claudeRuntimeEvents(okMsg, { readOnly: true })[0]).toMatchObject({
      type: "tool_completed",
      data: { callId: "t-ok", status: "done", isError: false, sandboxCwdWarning: true },
    });
    // Non-read-only runs keep is_error intact.
    expect(claudeRuntimeEvents(okMsg, { readOnly: false })[0]).toMatchObject({
      type: "tool_completed",
      data: { callId: "t-ok", status: "failed", isError: true },
    });
    // Real CLI errors accompanied by the cwd-* footer stay failed.
    const realFail = {
      type: "user",
      message: {
        content: [{
          type: "tool_result",
          tool_use_id: "t-fail",
          is_error: true,
          content: "Exit code 1\ngh: Not Found (HTTP 404)\nzsh:1: operation not permitted: /tmp/claude-501/cwd-abcd",
        }],
      },
    };
    expect(claudeRuntimeEvents(realFail, { readOnly: true })[0]).toMatchObject({
      type: "tool_completed",
      data: { callId: "t-fail", status: "failed", isError: true },
    });
  });
});
