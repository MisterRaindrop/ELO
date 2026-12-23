import { afterEach, describe, expect, it } from "vitest";
import { CoreDatabase } from "../../core/database";
import { ExecutionStore, type AgentSessionKey } from "../../executions/ExecutionStore";
import { AgentSessionCursorStore, type ScopedHandoffInput } from "./session-cursor-store";
import { classifyRestartRecovery, TurnRunStore, type CreateTurnInput } from "./turn-run-store";
import {
  canAutoApproveBotMutation, canReuseWarmToken, mapAskerToPrincipalKind, ScopeDeniedThisTurnError,
  TurnSecurityContextStore, type CreateContextInput,
} from "./turn-security-context";

const key: AgentSessionKey = {
  conversationId: "chat", botId: "bot", hostId: "moshi-core", targetSessionId: "workspace", provider: "claude", cwd: "/repo",
};
const context: CreateContextInput = {
  turnId: "t1", sessionId: "workspace", generation: 2, principalId: "user:7", principalKind: "owner",
  sessionSlot: "workspace", source: "app", botId: "bot", conversationId: "chat", workspaceLeaseId: "lease",
  hasUntrustedContext: false, readOnly: false, allowedTools: ["item_get", "item_set"],
  readableScopes: ["conversation:chat"], grantEpoch: 4,
};
const workspace: ScopedHandoffInput = {
  conversationId: "chat", sessionSlot: "workspace", principalKind: "owner", contextBoundarySeq: 0,
};
const restart = { resumeWorkOnRestart: true, alreadyAutoResumed: false };
const databases: CoreDatabase[] = [];
afterEach(() => { for (const core of databases.splice(0)) core.close(); });

function fixture() {
  const core = new CoreDatabase(":memory:");
  databases.push(core);
  const executions = new ExecutionStore(core);
  const execution = executions.create({
    mode: "chat", botId: key.botId, conversationId: key.conversationId, hostId: key.hostId,
    transport: "native", sessionId: key.targetSessionId, target: key.cwd, agent: key.provider, goal: "inspect",
  });
  const security = new TurnSecurityContextStore(core, () => 100);
  const runs = new TurnRunStore(core, () => 100);
  const cursors = new AgentSessionCursorStore(core);
  const turn: CreateTurnInput = {
    turnId: context.turnId, executionId: execution.id, sessionId: context.sessionId, ownerEpoch: 3, sessionEpoch: 5,
    effectiveProvider: "claude", effectiveModel: "sonnet", effectiveEffort: "high", readOnly: false,
  };
  const conversation = core.db.prepare(`
    INSERT INTO conversations (id, kind, name, created_at, updated_at) VALUES (?, 'direct', 'Chat', 'now', 'now')
  `);
  conversation.run("chat");
  conversation.run("other");
  let counter = 0;
  function message(text: string, options: {
    conversationId?: string; slot?: string; sender?: "me" | "bot" | "system"; meta?: Record<string, unknown>;
  } = {}): number {
    const { conversationId = "chat", slot = "workspace", sender = "me", meta } = options;
    return Number(core.db.prepare(`
      INSERT INTO messages (id, conversation_id, session_slot, sender, text, meta_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'now')
    `).run(`m${++counter}`, conversationId, slot, sender, text, meta ? JSON.stringify(meta) : null).lastInsertRowid);
  }
  return { core, executions, security, runs, cursors, turn, message };
}

describe("TurnSecurityContextStore", () => {
  it("maps every allowed admission identity to a principal kind", () => {
    const kinds = ["owner", "member", "bot", "webhook", "repo", "anyone"] as const;
    expect(kinds.map(mapAskerToPrincipalKind)).toEqual(["owner", "teammate", "automation", "automation", "automation", "external"]);
  });

  it("isolates warm tokens by concrete identity, slot, read-only mode and grant epoch", () => {
    const member = { ...context, principalKind: "teammate" as const };
    expect(canReuseWarmToken(undefined, member)).toBe(false);
    expect(canReuseWarmToken(member, { ...member })).toBe(true);
    for (const change of [{ principalId: "user:8" }, { sessionSlot: "ext:1" }, { readOnly: true }, { grantEpoch: 5 }]) {
      expect(canReuseWarmToken(member, { ...member, ...change })).toBe(false);
    }
  });

  it("only auto-approves a trusted writable owner", () => {
    expect(canAutoApproveBotMutation(context)).toBe(true);
    expect(canAutoApproveBotMutation({ ...context, hasUntrustedContext: true })).toBe(false);
    expect(canAutoApproveBotMutation({ ...context, readOnly: true })).toBe(false);
    for (const principalKind of ["teammate", "automation", "external"] as const) {
      expect(canAutoApproveBotMutation({ ...context, principalKind })).toBe(false);
    }
  });

  it("preserves append-only audit history across native session deletion and store recreation", () => {
    const { core, executions, security } = fixture();
    executions.bindAgentSession(key, "native");
    const first = security.createContext(context);
    const second = security.createContext({ ...context, turnId: "t2", bindingId: "1", readOnly: true, hasUntrustedContext: true });
    security.createContext({ ...context, turnId: "elsewhere", sessionId: "other" });
    expect(() => security.createContext({ ...context, principalId: "replacement" })).toThrow();
    core.db.exec("DELETE FROM agent_sessions");
    const reopened = new TurnSecurityContextStore(core);
    expect(reopened.getContext("t1")).toMatchObject({ ...context, createdAt: 100 });
    expect(reopened.listBySession("workspace")).toEqual([first, second]);
  });

  it("rejects absent, expired and out-of-scope grants with the same JSON-RPC error", () => {
    const { core, security } = fixture();
    security.createContext(context);
    expect(security.assertToolAllowed("t1", "item_get", 4)).toMatchObject(context);
    for (const [id, tool, epoch] of [["absent", "item_get", 4], ["t1", "item_get", 0], ["t1", "item", undefined]] as const) {
      const check = () => security.assertToolAllowed(id, tool, epoch);
      expect(check).toThrow(ScopeDeniedThisTurnError);
      expect(check).toThrow(expect.objectContaining({ jsonRpcCode: -32001, code: "SCOPE_DENIED_THIS_TURN" }));
    }
    for (const invalid of ["{", '"item_get"', '["item_get", 7]']) {
      core.db.prepare("UPDATE turn_security_contexts SET allowed_tools_json = ? WHERE turn_id = 't1'").run(invalid);
      expect(() => security.assertToolAllowed("t1", "item_get")).toThrow(ScopeDeniedThisTurnError);
    }
  });
});

describe("TurnRunStore", () => {
  it("rolls back the turn and its audit context together if either insert fails", () => {
    const { core, runs, turn, security } = fixture();
    security.createContext(context);
    expect(() => core.transaction(() => {
      runs.createTurn(turn);
      security.createContext(context);
    })).toThrow();
    expect(runs.getTurn("t1")).toBeUndefined();
    expect(security.getContext("t1")).toMatchObject(context);
  });

  it("orders multiple turns of one execution and uses the last visible effective model, even on timestamp ties", () => {
    const { runs, turn } = fixture();
    expect(runs.createTurn(turn)).toMatchObject({ ...turn, acceptanceState: "not_sent", status: "pending" });
    expect(runs.latestVisibleTurn(turn.sessionId)).toBeUndefined();
    runs.markAccepted("t1");
    expect(runs.markCompleted("t1", "completed")).toMatchObject({ acceptanceState: "completed", finishedAt: 100 });
    const modelSwitch = { from: { provider: "claude", model: "sonnet" }, to: { provider: "codex", model: "gpt" } };
    runs.createTurn({ ...turn, turnId: "t2", effectiveProvider: "codex", effectiveModel: "gpt", inputMessageSeq: 42 });
    runs.markAccepted("t2");
    runs.markCompleted("t2", "completed", { modelSwitch, finishedAt: 150 });
    runs.createTurn({ ...turn, turnId: "t3" });
    runs.markAccepted("t3");
    runs.markCompleted("t3", "cancelled");
    runs.createTurn({ ...turn, turnId: "t4" });
    runs.createTurn({ ...turn, turnId: "t5", sessionId: "other" });
    runs.markAccepted("t5");
    expect(runs.listByExecution(turn.executionId).map(({ turnId }) => turnId)).toEqual(["t1", "t2", "t3", "t4", "t5"]);
    expect(runs.latestVisibleTurn(turn.sessionId)).toMatchObject({
      turnId: "t2", effectiveProvider: "codex", effectiveModel: "gpt", inputMessageSeq: 42, modelSwitch, finishedAt: 150,
    });
  });

  it("retains writer identity and reconciles ambiguous delivery even after disconnection", () => {
    const { core, runs, turn } = fixture();
    expect(classifyRestartRecovery(runs.createTurn(turn), restart)).toBe("wait_for_user");
    runs.markSentUnknown(turn.turnId, { pid: 21, pgid: 20, startedAt: 95 });
    const reopened = new TurnRunStore(core);
    const sent = reopened.getTurn(turn.turnId)!;
    expect(sent).toMatchObject({ acceptanceState: "sent_unknown", writerPid: 21, writerPgid: 20, writerStartedAt: 95 });
    expect(classifyRestartRecovery(sent, restart)).toBe("require_reconcile");
    expect(() => reopened.markSentUnknown(turn.turnId)).toThrow();
    const unknown = reopened.markCompleted(turn.turnId, "unknown");
    expect(classifyRestartRecovery(unknown, restart)).toBe("require_reconcile");
    expect(() => reopened.markAccepted(turn.turnId)).toThrow();
    expect(() => reopened.markCompleted(turn.turnId, "completed")).toThrow();
  });

  it("only continues an interrupted accepted thread once and never resumes through a user wait", () => {
    const { runs, turn } = fixture();
    runs.createTurn(turn);
    runs.markSentUnknown(turn.turnId);
    const running = runs.markAccepted(turn.turnId);
    expect(running).toMatchObject({ status: "running", acceptanceState: "accepted" });
    expect(classifyRestartRecovery(running, restart)).toBe("resume_session_continue");
    expect(classifyRestartRecovery(running, { ...restart, resumeWorkOnRestart: false })).toBe("wait_for_user");
    expect(classifyRestartRecovery(running, { ...restart, alreadyAutoResumed: true })).toBe("wait_for_user");
    expect(() => runs.markSentUnknown(turn.turnId)).toThrow();
    const waiting = runs.markWaiting(turn.turnId, { pauseReason: "approval", requiresUserDecision: true });
    expect(waiting).toMatchObject({ status: "waiting", pauseReason: "approval", requiresUserDecision: true });
    expect(classifyRestartRecovery(waiting, restart)).toBe("wait_for_user");
    const done = runs.markCompleted(turn.turnId, "cancelled");
    expect(done).toMatchObject({ status: "cancelled", pauseReason: null, requiresUserDecision: false });
    expect(classifyRestartRecovery(done, restart)).toBe("wait_for_user");
    expect(() => runs.markWaiting(turn.turnId, { pauseReason: "user", requiresUserDecision: true })).toThrow();
  });
});

describe("AgentSessionCursorStore", () => {
  it("keeps failed deliveries ahead of completions and fences old preambles at /new", () => {
    const { core, cursors, executions, runs, turn, message } = fixture();
    const other = { ...key, provider: "codex" };
    expect(cursors.getCursor(key)).toBeUndefined();
    expect(() => cursors.advanceDelivered(key, 1)).toThrow();
    executions.bindAgentSession(key, "native-claude");
    executions.bindAgentSession(other, "native-codex");
    const completed = message("done");
    const failed = message("do once");
    cursors.advanceCompleted(key, completed, "v1");
    runs.createTurn({ ...turn, inputMessageSeq: failed });
    runs.markAccepted(turn.turnId);
    cursors.advanceDelivered(key, failed);
    const failure = runs.markCompleted(turn.turnId, "failed");
    expect(failure.acceptanceState).toBe("accepted");
    expect(classifyRestartRecovery(failure, restart)).toBe("wait_for_user");
    cursors.advanceDelivered(key, completed);
    expect(new AgentSessionCursorStore(core).getCursor(key)).toMatchObject({
      lastDeliveredSeq: failed, lastCompletedSeq: completed, preambleRevision: "v1",
    });
    expect(cursors.getCursor(other)).toEqual({
      lastDeliveredSeq: 0, lastCompletedSeq: 0, contextBoundarySeq: 0, retentionGeneration: 1, preambleRevision: null,
    });
    const boundary = message("/new");
    cursors.advanceContextBoundary(key, boundary);
    cursors.advanceContextBoundary(key, completed);
    expect(cursors.advanceCompleted(key, completed, "old")).toMatchObject({ contextBoundarySeq: boundary, preambleRevision: null });
    const latest = message("next");
    cursors.advanceCompleted(key, latest, "v2");
    expect(cursors.advanceCompleted(key, completed, "v1")).toMatchObject({
      lastDeliveredSeq: latest, lastCompletedSeq: latest, preambleRevision: "v2",
    });
  });

  it("checks the exact scoped anchor despite interleaved global sequence numbers and detects actual pruning", () => {
    const { core, cursors, message } = fixture();
    message("older retained message");
    const anchor = message("anchor");
    for (let i = 0; i < 40; i++) message("unrelated", { conversationId: "other" });
    const otherSlot = message("external", { slot: "ext:1" });
    expect(message("later")).toBeGreaterThan(anchor + 1);
    for (let i = 0; i < 40; i++) message(`follow-up ${i}`);
    expect(cursors.buildScopedHandoffSummary(workspace).text).toContain("[me] anchor");
    expect(cursors.hasRetentionGap("chat", "workspace", 0, 1)).toBe(false);
    expect(cursors.hasRetentionGap("chat", "workspace", anchor, 1)).toBe(false);
    expect(cursors.hasRetentionGap("other", "workspace", anchor, 1)).toBe(true);
    expect(cursors.hasRetentionGap("chat", "workspace", otherSlot, 1)).toBe(true);
    core.db.prepare("DELETE FROM messages WHERE seq = ?").run(anchor);
    expect(cursors.hasRetentionGap("chat", "workspace", anchor, 1)).toBe(true);
    expect(cursors.hasRetentionGap("chat", "ext:1", otherSlot, 1)).toBe(false);
  });

  it("invalidates a stale retention generation only for its conversation and slot", () => {
    const { cursors, executions, message } = fixture();
    executions.bindAgentSession(key, "native");
    const anchor = message("still present");
    const otherSlot = message("external", { slot: "ext:1" });
    cursors.advanceRetentionGeneration(key, 2);
    expect(cursors.advanceRetentionGeneration(key, 1).retentionGeneration).toBe(2);
    expect(cursors.hasRetentionGap("chat", "workspace", anchor, 1)).toBe(true);
    expect(cursors.hasRetentionGap("chat", "workspace", anchor, 2)).toBe(false);
    expect(cursors.hasRetentionGap("chat", "ext:1", otherSlot, 1)).toBe(false);
  });

  it("never mixes workspace, external slots or conversations and skips system receipts", () => {
    const { cursors, message } = fixture();
    message("private");
    message("channel", { slot: "ext:1" });
    message("another channel", { slot: "ext:2" });
    message("receipt", { sender: "system", meta: { kind: "turn_receipt" } });
    message("private reply", { sender: "bot" });
    message("unrelated", { conversationId: "other" });
    message("elsewhere", { conversationId: "other", slot: "ext:1" });
    expect(cursors.buildScopedHandoffSummary(workspace)).toEqual({
      text: "[me] private\n[bot] private reply", truncated: false, hasUntrustedContext: false,
    });
    expect(cursors.buildScopedHandoffSummary({ ...workspace, sessionSlot: "ext:1", principalKind: "external" }))
      .toEqual({ text: "[me] channel", truncated: false, hasUntrustedContext: true });
    expect(cursors.buildScopedHandoffSummary({ ...workspace, principalKind: "external" }).text).toBe("");
  });

  it("keeps external material untrusted across truncation and clears history at the explicit boundary", () => {
    const { cursors, message } = fixture();
    message("PR comment", { sender: "system", meta: { source: "github" } });
    const boundary = message("/new");
    message("a".repeat(100));
    message("b".repeat(100));
    const small = { ...workspace, maxChars: 23, maxItemChars: 13 };
    expect(cursors.buildScopedHandoffSummary(small)).toEqual({
      text: "[me] aaaa\n[me] bbbbbbbb", truncated: true, hasUntrustedContext: true,
    });
    expect(cursors.buildScopedHandoffSummary({ ...small, contextBoundarySeq: boundary }).hasUntrustedContext).toBe(false);
    expect(cursors.buildScopedHandoffSummary({ ...workspace, contextBoundarySeq: boundary }).text).not.toContain("/new");
    message("[Moshi 仓库规则：review] external", { sender: "system" });
    expect(cursors.buildScopedHandoffSummary({ ...small, contextBoundarySeq: boundary }).hasUntrustedContext).toBe(true);
  });

  it("inherits scoped audit evidence after retention removes the original material", () => {
    const { core, message, runs, security, cursors, turn } = fixture();
    security.createContext({ ...context, turnId: "external", sessionSlot: "ext:1", source: "github" });
    security.createContext({ ...context, turnId: "other", conversationId: "other", hasUntrustedContext: true });
    expect(cursors.buildScopedHandoffSummary(workspace).hasUntrustedContext).toBe(false);
    const inputMessageSeq = message("review");
    core.transaction(() => {
      runs.createTurn({ ...turn, inputMessageSeq });
      security.createContext({ ...context, hasUntrustedContext: true });
    });
    message("summary of external comments", { sender: "bot" });
    core.db.prepare("DELETE FROM messages WHERE seq = ?").run(inputMessageSeq);
    const handoff = cursors.buildScopedHandoffSummary(workspace);
    expect(handoff.hasUntrustedContext).toBe(true);
    expect(canAutoApproveBotMutation({ ...context, hasUntrustedContext: handoff.hasUntrustedContext })).toBe(false);
    const boundary = message("/new");
    message("new request");
    expect(cursors.buildScopedHandoffSummary({ ...workspace, contextBoundarySeq: boundary }))
      .toEqual({ text: "[me] new request", truncated: false, hasUntrustedContext: false });
  });

  it("bounds long summaries including labels and separators without cutting a surrogate pair", () => {
    const { cursors, message } = fixture();
    message("😀");
    expect(cursors.buildScopedHandoffSummary({ ...workspace, maxChars: 6 }).text).toBe("[me] ");
    expect(cursors.buildScopedHandoffSummary({ ...workspace, maxChars: 0 }).text).toBe("");
    for (let i = 0; i < 12; i++) message("x".repeat(20_000), { sender: "bot" });
    const summary = cursors.buildScopedHandoffSummary(workspace);
    expect(summary.truncated).toBe(true);
    expect(summary.text).toHaveLength(12_000);
    expect(summary.text.split("\n").every((line) => line.length <= 1_500)).toBe(true);
  });
});
