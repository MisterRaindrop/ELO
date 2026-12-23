import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CoreDatabase } from "../core/database";
import { executionReport } from "./ExecutionReport";
import { ExecutionStore, publicExecution } from "./ExecutionStore";
import { claudeRuntimeEvent, codexRuntimeEvent } from "../agents/native-events";

function store(): ExecutionStore {
  return new ExecutionStore(new CoreDatabase(":memory:"), () => new Date("2026-10-21T01:00:00.000Z"));
}

function create(value: ExecutionStore, goal: string) {
  return value.create({ botId: "bot", conversationId: "conversation", hostId: "local", target: goal, goal, dispatchedBy: "user" });
}

describe("editable execution queue", () => {
  it("assigns global positions and supports edit, move and run-next", () => {
    const value = store();
    const first = create(value, "one");
    const second = create(value, "two");
    const third = create(value, "three");
    expect(value.active().map((item) => item.id)).toEqual([first.id, second.id, third.id]);
    value.updateQueuedGoal(second.id, "two edited");
    value.moveQueued(third.id, second.id);
    expect(value.active().map((item) => item.goal)).toEqual(["one", "three", "two edited"]);
    value.runQueuedNext(second.id);
    expect(value.active().map((item) => item.goal)).toEqual(["two edited", "one", "three"]);
  });

  it("does not edit a task after it starts", () => {
    const value = store();
    const execution = create(value, "one");
    value.transition(execution.id, "understanding");
    expect(() => value.updateQueuedGoal(execution.id, "changed")).toThrow(/排队/u);
  });
});

describe("runtime events and evidence export", () => {
  it("persists a native provider session per Bot for the same linked target", () => {
    const value = store();
    const first = value.create({ botId: "bot", conversationId: "conversation", hostId: "moshi-core", transport: "native",
      target: "Codex · repo", sessionId: "native-config", nativeCwd: "/tmp/repo", agent: "codex", goal: "first", dispatchedBy: "user" });
    value.update(first.id, { nativeSessionId: "thread-123" });
    expect(value.get(first.id)).toMatchObject({ transport: "native", cwd: "/tmp/repo", nativeSessionId: "thread-123", agent: "codex", sessionIsolation: "independent" });
    const key = { conversationId: "conversation", botId: "bot", hostId: "moshi-core", targetSessionId: "native-config", provider: "codex" as const, cwd: "/tmp/repo" };
    expect(value.bindAgentSession(key, "thread-123")).toBe(true);
    expect(value.agentSession(key)).toBe("thread-123");
    expect(value.agentSession({ ...key, botId: "other" })).toBeUndefined();
    expect(value.bindAgentSession({ ...key, botId: "other" }, "thread-123")).toBe(false);
    expect(value.bindAgentSession(key, "thread-456")).toBe(true);
    expect(value.agentSession(key)).toBe("thread-456");
    // Replacing the active thread does not free the old id for another Bot.
    expect(value.bindAgentSession({ ...key, botId: "other" }, "thread-123")).toBe(false);
    expect(create(value, "legacy").sessionIsolation).toBe("shared_legacy");
  });

  it("migrates saved native sessions to their first Bot only (schema v19)", () => {
    const dir = mkdtempSync(join(tmpdir(), "moshi-v19-"));
    const path = join(dir, "core.sqlite");
    try {
      const before = new CoreDatabase(path);
      before.db.exec("DROP TABLE bot_item_seen; DROP TABLE bot_item_events; DROP TABLE bot_item_links; DROP TABLE bot_items; DROP TABLE bot_memories; DROP TABLE group_budgets; DROP INDEX conversations_one_thread_per_task; DROP INDEX conversations_by_parent; ALTER TABLE conversations DROP COLUMN read_at; ALTER TABLE conversations DROP COLUMN review_queued_at; ALTER TABLE conversations DROP COLUMN review_state; ALTER TABLE conversations DROP COLUMN task_id; ALTER TABLE conversations DROP COLUMN parent_id; ALTER TABLE conversations DROP COLUMN workspace_json; ALTER TABLE bots DROP COLUMN reasoning_effort; ALTER TABLE bots DROP COLUMN model; ALTER TABLE bots DROP COLUMN default_agent; ALTER TABLE executions DROP COLUMN worktree_json; DROP TABLE bot_handoffs; DROP TABLE agent_session_owners; DROP TABLE agent_sessions; PRAGMA user_version = 18");
      const insert = before.db.prepare(`INSERT INTO executions (id, bot_id, conversation_id, host_id, target, session_id, goal, state, max_rounds, deadline_at,
        created_at, updated_at, transport, native_cwd, native_session_id, agent) VALUES (?, ?, 'c', 'moshi-core', 't', 'native-1', 'g', 'done', 1, 'x', ?, ?, 'native', '/repo', ?, 'codex')`);
      // Before v19 two Bots of one group continued the same thread; it stays with the first.
      insert.run("e1", "bot-a", "2026-10-01T00:00:00.000Z", "2026-10-01T00:00:00.000Z", "thread-shared");
      insert.run("e2", "bot-b", "2026-10-02T00:00:00.000Z", "2026-10-02T00:00:00.000Z", "thread-shared");
      insert.run("e3", "bot-c", "2026-10-03T00:00:00.000Z", "2026-10-03T00:00:00.000Z", "thread-c");
      insert.run("e4", "bot-c", "2026-10-04T00:00:00.000Z", "2026-10-04T00:00:00.000Z", "thread-c-new");
      insert.run("e5", "bot-b", "2026-10-05T00:00:00.000Z", "2026-10-05T00:00:00.000Z", "thread-b");
      before.close();
      const afterDb = new CoreDatabase(path);
      try {
        const after = new ExecutionStore(afterDb);
        const key = { conversationId: "c", hostId: "moshi-core", targetSessionId: "native-1", provider: "codex" as const, cwd: "/repo" };
        expect(after.agentSession({ ...key, botId: "bot-a" })).toBe("thread-shared");
        expect(after.agentSession({ ...key, botId: "bot-b" })).toBe("thread-b");
        expect(after.agentSession({ ...key, botId: "bot-c" })).toBe("thread-c-new");
        expect(after.bindAgentSession({ ...key, botId: "bot-b" }, "thread-shared")).toBe(false);
        expect(after.bindAgentSession({ ...key, botId: "bot-b" }, "thread-c")).toBe(false);
        expect(after.handoffs()).toEqual([]);
      } finally {
        afterDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stores handoffs once per source message and recipient, with compare-and-set state changes", () => {
    const core = new CoreDatabase(":memory:");
    const value = new ExecutionStore(core);
    const input = { conversationId: "conversation", chainId: "m1", hop: 1, visited: ["a"], fromBotId: "a", toBotId: "b", sourceMessageId: "m1",
      evidence: { fromBotName: "A", toBotName: "B", request: "@B go", result: "full result" }, state: "pending" as const };
    // bot_handoffs references conversations; this bare store has none, so add one.
    core.db.prepare("INSERT INTO conversations (id, kind, name, created_at, updated_at) VALUES ('conversation', 'group', 'g', 'x', 'x')").run();
    const first = value.insertHandoff(input);
    expect(first.created).toBe(true);
    expect(value.insertHandoff({ ...input, state: "skipped" })).toMatchObject({ created: false, handoff: { id: first.handoff.id, state: "pending" } });
    expect(value.updateHandoff(first.handoff.id, ["pending"], { state: "dispatched", executionId: "exec-1" })).toMatchObject({ state: "dispatched", executionId: "exec-1" });
    expect(value.updateHandoff(first.handoff.id, ["pending"], { state: "failed" })).toBeUndefined();
    expect(value.handoffForExecution("exec-1")?.id).toBe(first.handoff.id);
    expect(value.handoffs({ chainId: "m1", states: ["dispatched"] })).toHaveLength(1);
    expect(value.handoff(first.handoff.id)?.evidence.result).toBe("full result");
  });

  it("deduplicates normalized events and redacts secrets from both formats", () => {
    const value = store();
    const execution = create(value, "inspect /Users/alice/project with ghp-abcdefghijklmnop");
    const event = { id: "provider-event", executionId: execution.id, source: "codex" as const, type: "tool_started" as const, detail: "Bearer abcdefghijklmnop" };
    value.appendRuntimeEvent(event);
    value.appendRuntimeEvent(event);
    expect(value.runtimeEvents(execution.id)).toHaveLength(1);
    for (const format of ["markdown", "json"] as const) {
      const report = executionReport({ execution: publicExecution(value.get(execution.id)!), events: value.events(execution.id), runtimeEvents: value.runtimeEvents(execution.id), approvals: [] }, format);
      expect(report.content).toContain("[REDACTED]");
      expect(report.content).toContain("/Users/[USER]");
      expect(report.content).not.toContain("abcdefghijklmnop");
    }
  });

  it("maps Codex app-server and Claude Agent SDK events", () => {
    expect(codexRuntimeEvent("item/started", { threadId: "t", item: { id: "i", type: "commandExecution", command: "npm test" } })).toMatchObject({
      source: "codex",
      type: "tool_started",
      detail: "运行 npm test",
      data: expect.objectContaining({ callId: "i", summary: "运行 npm test", rawDetail: "npm test" }),
    });
    expect(claudeRuntimeEvent({ type: "tool_progress", session_id: "s", tool_name: "Bash", elapsed_time_seconds: 3 })).toMatchObject({ source: "claude", type: "tool_started", title: "Bash" });
  });
});
