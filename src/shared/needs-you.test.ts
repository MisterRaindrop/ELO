import { describe, expect, it } from "vitest";
import { terminalAgents } from "./agent-catalog";
import type { SessionRecord } from "./contracts";
import type { ApprovalRecord, ExecutionRecord } from "./execution-contracts";
import { buildNeedsYou } from "./needs-you";

describe("terminal needs-you rows", () => {
  it("keeps the first matching name and first undecided approval with duplicate IDs", () => {
    const execution = { id: "x", botId: "b", state: "waiting_approval", goal: "Check" } as ExecutionRecord;
    const approval: ApprovalRecord = { id: "a", executionId: "x", command: "first", requestedAt: "", risk: "low" };
    const rows = buildNeedsYou({
      bots: [{ id: "b", name: "First" }, { id: "b", name: "Last" }],
      executions: [execution, { ...execution, id: "y", botId: "gone" }],
      approvals: [{ ...approval, id: "done", decision: "approved" }, approval, { ...approval, id: "b", command: "last" }],
      items: [], now: 0,
    });
    expect(rows).toMatchObject([{ key: "approval:a", botName: "First", detail: "first" }, { key: "approval:y" }]);
    expect(rows[1]).not.toHaveProperty("botName");
  });

  it.each(terminalAgents.filter((agent) => !agent.hooks))("ignores a guessed wait for $id", (agent) => {
    const session: SessionRecord = { id: "s", hostId: "h", provider: "moshi", remoteSessionId: "work", agentType: agent.id, runtimeState: "waiting", attentionType: "permission" };
    const sources = { sessions: [session], bots: [], executions: [], approvals: [], items: [], now: 0 };
    expect(buildNeedsYou(sources)).toEqual([]);
    expect(buildNeedsYou({ ...sources, sessions: [{ ...session, agentType: "claude" }] })).toHaveLength(1);
  });
});
