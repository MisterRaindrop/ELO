import { afterEach, describe, expect, it } from "vitest";
import type { AgentRuntimeEvent } from "../../shared/execution-contracts";
import { CoreDatabase } from "../core/database";
import { ExecutionStore } from "./ExecutionStore";

const databases: CoreDatabase[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });

function fixture() {
  const core = new CoreDatabase(":memory:");
  databases.push(core);
  const store = new ExecutionStore(core);
  const execution = store.create({ botId: "bot", conversationId: "chat", hostId: "moshi-core", target: "repo", goal: "inspect", dispatchedBy: "user" });
  const append = (event: Partial<AgentRuntimeEvent> = {}) => store.appendRuntimeEvent({
    executionId: execution.id, source: "codex", type: "tool_started", ...event,
  });
  return { store, execution, append, activities: () => store.get(execution.id)!.activities! };
}

describe("structured runtime activities", () => {
  it("projects tool fields, raw detail and output without losing runtime evidence", () => {
    const t = fixture();
    const data = { callId: "call-1", kind: "tool", status: "done", tool: "Bash", summary: "git status", rawDetail: "/bin/zsh -lc 'git status'", output: "clean", approvalId: "approval-1", approvalDecision: "approved_once" };
    t.append({ id: "tool", type: "tool_completed", title: "Command", detail: "short", data });
    t.append({ id: "tool", data });
    expect(t.activities()).toEqual([{ seq: 1, event: "tool_completed", at: expect.any(String), detail: data.rawDetail,
      callId: "call-1", kind: "tool", status: "done", tool: "Bash", summary: "git status", output: "clean", approvalId: "approval-1", approvalDecision: "approved_once" }]);
    expect(t.store.runtimeEvents(t.execution.id)[0].data).toEqual(data);
    t.append({ detail: "fallback detail", data: { rawDetail: "  " } });
    t.append({ title: "fallback title" });
    expect(t.activities().slice(-2).map((activity) => activity.detail)).toEqual(["fallback detail", "fallback title"]);
  });

  it("replaces cumulative reasoning in place while keeping its seq and intervening tools", () => {
    const t = fixture();
    t.append({ type: "reasoning", at: "2026-11-30T01:00:00Z", detail: "First", data: { callId: "thought", kind: "reasoning", status: "running" } });
    t.append({ data: { callId: "tool", kind: "tool" } });
    for (let i = 0; i < 30; i++) t.append({ type: "reasoning", detail: `First, then ${i}`, data: { callId: "thought", kind: "reasoning", status: i === 29 ? "done" : "running" } });
    expect(t.activities()).toHaveLength(2);
    expect(t.activities()[0]).toMatchObject({ seq: 1, detail: "First, then 29", status: "done" });
    expect(t.activities()[0].at).not.toBe("2026-11-30T01:00:00Z");
    t.append({ type: "reasoning", data: { callId: "another-thought", kind: "reasoning" } });
    expect(t.activities().map((activity) => activity.seq)).toEqual([1, 2, 3]);
    expect(t.store.runtimeEvents(t.execution.id)).toHaveLength(33);
  });

  it.each(["codex", "tmux"])("preserves %s approval resolution receipts alongside tool activities", (source) => {
    const t = fixture();
    t.append({ data: { callId: "call", kind: "tool" } });
    t.append({ source, type: "approval_resolved", data: { callId: "call", approvalId: "approval", kind: "approval", status: "done", approvalDecision: "approved_always" } });
    expect(t.activities()[1]).toMatchObject({ event: "approval_resolved", callId: "call", approvalId: "approval", approvalDecision: "approved_always" });
  });

  it("retains eighty activities across a multi-tool turn", () => {
    const t = fixture();
    for (let i = 0; i < 90; i++) t.append({ data: { callId: `tool-${i}` } });
    expect(t.activities()).toHaveLength(80);
    expect(t.activities()[0]).toMatchObject({ seq: 11, callId: "tool-10" });
    expect(t.activities().at(-1)).toMatchObject({ seq: 90 });
  });
});
