import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreDatabase } from "../../core/database";
import { BotMessageSearch } from "./bot-message-search";
import { BudgetStore } from "./budget-store";
import { ChannelGateway } from "./channel-gateway";
import { InMemoryRemoteWorkerServer, RemoteWorkerCoordinator, WORKER_JOB_PROTOCOL } from "./remote-worker-protocol";
import { ScopeDeniedThisTurnError } from "./turn-security-context";
import { WorkerDispatcher } from "./worker-dispatcher";

describe("worker.job.v1", () => {
  let core: CoreDatabase;
  let gateway: ChannelGateway;
  let workers: WorkerDispatcher;
  let server: InMemoryRemoteWorkerServer;
  let coordinator: RemoteWorkerCoordinator;
  let jobId: string;
  const submission = {
    operationId: "op", repoCwd: "/repo", prompt: "Run tests",
    lockedProvider: "codex", lockedModel: "gpt", lockedEffort: "high",
  };
  const approval = { approvalId: "a", summary: "Allow publishing?" };

  beforeEach(() => {
    core = new CoreDatabase(":memory:");
    gateway = new ChannelGateway(core);
    workers = new WorkerDispatcher(core, gateway);
    server = new InMemoryRemoteWorkerServer();
    coordinator = new RemoteWorkerCoordinator(core, workers, server);
    const budget = new BudgetStore(core).ensureBudget({ rootKind: "owner_turn", rootId: "turn" });
    workers.enqueueJob({
      ...submission, botId: "bot", budgetId: budget.id, parentTurnId: "turn", parentConversationId: "chat",
    });
    jobId = workers.claimNextRequested()[0].jobId;
  });
  afterEach(() => core.close());

  async function dispatch() {
    const attempt = await coordinator.dispatchAttempt(jobId, "linux");
    return { ...attempt, remoteJobHandle: attempt.remoteJobHandle! };
  }

  it("persists before submitting and deduplicates even concurrent replays of the operation", async () => {
    expect(WORKER_JOB_PROTOCOL).toBe("worker.job.v1");
    const submit = server.submit.bind(server);
    const call = vi.spyOn(server, "submit").mockImplementationOnce((request) => {
      expect(workers.getAttempt(request.attemptId)).toMatchObject({
        jobId, attemptGeneration: request.attemptGeneration, hostId: "linux", remoteJobHandle: null,
      });
      return submit(request);
    });
    const { attemptId, remoteJobHandle, attemptGeneration } = await dispatch();
    const request = { ...submission, jobId, attemptId, attemptGeneration };
    expect(call).toHaveBeenCalledWith(request);
    expect(new WorkerDispatcher(core).getAttempt(attemptId)?.remoteJobHandle).toBe(remoteJobHandle);
    const replay = { remoteJobHandle, accepted: true, deduplicated: true };
    expect(await Promise.all([server.submit(request), server.submit({ ...request, attemptId: "retry" })]))
      .toEqual([replay, replay]);
    expect(await server.getStatus({ remoteJobHandle })).toMatchObject({ state: "running", lastEventSeq: 1 });
    server.complete(remoteJobHandle, "succeeded", { tests: 1 });
    expect(await server.submit(request)).toEqual(replay);
    expect(await server.getResult({ remoteJobHandle })).toEqual({ state: "succeeded", summary: { tests: 1 } });
  });

  it("disconnects without cancelling, then follows the stored cursor across pages and restarts", async () => {
    const submit = vi.spyOn(server, "submit");
    const cancel = vi.spyOn(server, "cancel");
    const read = vi.spyOn(server, "readEvents");
    const ack = vi.spyOn(server, "ackEvents");
    const { attemptId, remoteJobHandle, attemptGeneration } = await dispatch();
    coordinator.handleDisconnect(attemptId);
    expect(workers.getAttempt(attemptId)?.state).toBe("disconnected");
    expect(workers.getJob(jobId)?.state).toBe("disconnected");
    expect(cancel).not.toHaveBeenCalled();
    for (let i = 1; i <= 104; i++) server.appendEvent(remoteJobHandle, "output", { i });
    expect(await coordinator.reconcileOnReconnect(attemptId)).toMatchObject({
      status: "running", attempt: { state: "running", lastEventSeq: 105 },
    });
    expect(read.mock.calls.map(([input]) => input.afterSeq)).toEqual([0, 100]);
    expect(ack).toHaveBeenCalledWith({ remoteJobHandle, attemptGeneration, upToSeq: 105 });
    coordinator.handleDisconnect(attemptId);
    server.appendEvent(remoteJobHandle, "output", { i: 105 });
    const recovered = new RemoteWorkerCoordinator(core, new WorkerDispatcher(core, gateway), server);
    await recovered.reconcileOnReconnect(attemptId);
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ remoteJobHandle, afterSeq: 105 }));
    expect(workers.getAttempt(attemptId)?.lastEventSeq).toBe(106);
    expect(ack).toHaveBeenLastCalledWith({ remoteJobHandle, attemptGeneration, upToSeq: 106 });
    expect(await server.ackEvents({ remoteJobHandle, attemptGeneration, upToSeq: 1 })).toEqual({ ackedSeq: 106 });
    expect(gateway.claimPendingInbox(1)).toBeUndefined();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  });

  it("keeps an offline approval paused across polls and resumes only on an explicit decision", async () => {
    const submit = vi.spyOn(server, "submit");
    const { attemptId, remoteJobHandle } = await dispatch();
    coordinator.handleDisconnect(attemptId);
    server.pauseForApproval(remoteJobHandle, approval);
    for (let i = 0; i < 2; i++) {
      expect(await coordinator.reconcileOnReconnect(attemptId)).toEqual({
        status: "approval_paused", pendingApproval: approval,
      });
      expect(workers.getAttempt(attemptId)).toMatchObject({ state: "disconnected", lastEventSeq: 2, finishedAt: null });
      expect(await server.getResult({ remoteJobHandle })).toBeUndefined();
    }
    expect(() => server.complete(remoteJobHandle, "succeeded", {})).toThrow();
    expect(() => server.resolveApproval(remoteJobHandle, "wrong", true)).toThrow();
    expect(gateway.claimPendingInbox(1)).toBeUndefined();
    server.resolveApproval(remoteJobHandle, approval.approvalId, true);
    expect(await coordinator.reconcileOnReconnect(attemptId)).toMatchObject({
      status: "running", attempt: { lastEventSeq: 3 },
    });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("reports a denied approval without resuming the worker", async () => {
    const { attemptId, remoteJobHandle } = await dispatch();
    coordinator.handleDisconnect(attemptId);
    server.pauseForApproval(remoteJobHandle, approval);
    server.resolveApproval(remoteJobHandle, approval.approvalId, false);
    expect(await coordinator.reconcileOnReconnect(attemptId)).toMatchObject({
      status: "failed", attempt: { resultSummary: { approvalId: "a", reason: "approval_denied" } },
    });
    expect(() => server.appendEvent(remoteJobHandle, "output")).toThrow();
  });

  it.each(["succeeded", "failed"] as const)("persists %s from getResult and delivers a single report", async (state) => {
    const submit = vi.spyOn(server, "submit");
    const result = vi.spyOn(server, "getResult");
    const { attemptId, remoteJobHandle } = await dispatch();
    coordinator.handleDisconnect(attemptId);
    const summary = { exitCode: state === "succeeded" ? 0 : 1 };
    server.complete(remoteJobHandle, state, summary);
    expect(await coordinator.reconcileOnReconnect(attemptId)).toMatchObject({ status: state });
    expect(result).toHaveBeenCalledWith({ remoteJobHandle });
    expect(workers.getAttempt(attemptId)).toMatchObject({ state, resultSummary: summary, lastEventSeq: 2 });
    expect(workers.getJob(jobId)?.state).toBe(state);
    await coordinator.reconcileOnReconnect(attemptId);
    expect(gateway.claimPendingInbox(1)).toMatchObject({
      source: "worker_report", dedupeKey: `worker:${attemptId}:done`, externalKey: "chat",
      payload: { state, summary, jobId, attemptId, parentTurnId: "turn" },
    });
    expect(gateway.claimPendingInbox(1)).toBeUndefined();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("keeps an unknown handle fenced when the remote loses its history", async () => {
    const { attemptId } = await dispatch();
    coordinator.handleDisconnect(attemptId);
    const replacement = new InMemoryRemoteWorkerServer();
    const submit = vi.spyOn(replacement, "submit");
    const recovered = new RemoteWorkerCoordinator(core, workers, replacement);
    expect(await recovered.reconcileOnReconnect(attemptId)).toMatchObject({ status: "unknown" });
    expect(workers.getAttempt(attemptId)).toMatchObject({ state: "unknown", finishedAt: null });
    expect(workers.getJob(jobId)).toMatchObject({ state: "unknown", activeAttemptId: attemptId });
    await expect(recovered.dispatchAttempt(jobId, "linux")).rejects.toThrow();
    expect(submit).not.toHaveBeenCalled();
    expect(gateway.claimPendingInbox(1)).toBeUndefined();
  });

  it("acknowledges the surviving event log without reporting an unknown exit as completion", async () => {
    const submit = vi.spyOn(server, "submit");
    const ack = vi.spyOn(server, "ackEvents");
    const { attemptId, remoteJobHandle, attemptGeneration } = await dispatch();
    coordinator.handleDisconnect(attemptId);
    server.appendEvent(remoteJobHandle, "output", { line: "still working" });
    server.markUnknown(remoteJobHandle);
    expect(await coordinator.reconcileOnReconnect(attemptId)).toMatchObject({
      status: "unknown", attempt: { lastEventSeq: 2, finishedAt: null },
    });
    expect(ack).toHaveBeenCalledWith({ remoteJobHandle, attemptGeneration, upToSeq: 2 });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(gateway.claimPendingInbox(1)).toBeUndefined();
  });

  it("does not issue a new operation after a lost submit ACK", async () => {
    const submit = server.submit.bind(server);
    const calls = vi.spyOn(server, "submit").mockImplementationOnce(async (input) => {
      await submit(input);
      throw new Error("lost ACK");
    });
    await expect(dispatch()).rejects.toThrow("lost ACK");
    const attemptId = workers.getJob(jobId)!.activeAttemptId!;
    expect(workers.getAttempt(attemptId)).toMatchObject({ state: "disconnected", remoteJobHandle: null });
    expect(await coordinator.reconcileOnReconnect(attemptId)).toMatchObject({ status: "unknown" });
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("rejects stale generations and gaps before advancing or acknowledging a cursor", async () => {
    const { attemptId, remoteJobHandle, attemptGeneration } = await dispatch();
    coordinator.handleDisconnect(attemptId);
    const ack = vi.spyOn(server, "ackEvents");
    vi.spyOn(server, "getStatus").mockResolvedValueOnce({ state: "running", attemptGeneration: 2, lastEventSeq: 1 });
    await expect(coordinator.reconcileOnReconnect(attemptId)).rejects.toThrow(/generation/);
    vi.spyOn(server, "readEvents").mockResolvedValueOnce({
      events: [{ seq: 2, attemptGeneration, type: "output", payload: {} }], nextSeq: 2,
    });
    await expect(coordinator.reconcileOnReconnect(attemptId)).rejects.toThrow(/page/);
    expect(workers.getAttempt(attemptId)?.lastEventSeq).toBe(0);
    expect(ack).not.toHaveBeenCalled();
    await expect(server.ackEvents({ remoteJobHandle, attemptGeneration: 2, upToSeq: 1 })).rejects.toThrow(/generation/);
  });

  it("commits event receipts before ACK and retries without duplicating events", async () => {
    const { attemptId } = await dispatch();
    coordinator.handleDisconnect(attemptId);
    const read = vi.spyOn(server, "readEvents");
    vi.spyOn(server, "ackEvents").mockRejectedValueOnce(new Error("lost event ACK"));
    await expect(coordinator.reconcileOnReconnect(attemptId)).rejects.toThrow("lost event ACK");
    expect(workers.getAttempt(attemptId)).toMatchObject({ state: "disconnected", lastEventSeq: 1 });
    await coordinator.reconcileOnReconnect(attemptId);
    expect(read.mock.calls.map(([request]) => request.afterSeq)).toEqual([0, 1]);
    expect(core.db.prepare("SELECT dedupe_key FROM channel_inbox").all()).toEqual([
      { dedupe_key: `worker:${attemptId}:1` },
    ]);
  });

  it("fences cancellation at both ends and confirms the result before committing cancellation", async () => {
    const { attemptId, remoteJobHandle, attemptGeneration } = await dispatch();
    const stale = { cancelled: false, state: "running", staleGeneration: true };
    expect(await coordinator.cancelAttempt(attemptId, 0)).toEqual(stale);
    expect(await server.cancel({ remoteJobHandle, expectedGeneration: 0 })).toEqual(stale);
    expect(workers.getAttempt(attemptId)?.state).toBe("running");
    const cancel = vi.spyOn(server, "cancel");
    vi.spyOn(server, "getResult").mockResolvedValueOnce(undefined);
    await expect(coordinator.cancelAttempt(attemptId, attemptGeneration, "stop")).rejects.toThrow(/Unconfirmed/);
    expect(cancel).toHaveBeenCalledWith({ remoteJobHandle, expectedGeneration: attemptGeneration, reason: "stop" });
    expect(workers.getAttempt(attemptId)?.state).toBe("running");
    expect(gateway.claimPendingInbox(1)).toBeUndefined();
    coordinator.handleDisconnect(attemptId);
    await coordinator.reconcileOnReconnect(attemptId);
    expect(workers.getAttempt(attemptId)).toMatchObject({ state: "cancelled", resultSummary: { reason: "stop" } });
    expect(gateway.claimPendingInbox(1)?.payload).toMatchObject({ state: "cancelled" });
  });

  it("preserves a completion that races with cancellation", async () => {
    const { attemptId, remoteJobHandle, attemptGeneration } = await dispatch();
    server.complete(remoteJobHandle, "succeeded", { passed: 12 });
    expect(await coordinator.cancelAttempt(attemptId, attemptGeneration)).toEqual({ cancelled: false, state: "succeeded" });
    expect(workers.getAttempt(attemptId)).toMatchObject({ state: "succeeded", resultSummary: { passed: 12 } });
  });

  it("can cancel a paused attempt without approving it", async () => {
    const { attemptId, remoteJobHandle, attemptGeneration } = await dispatch();
    coordinator.handleDisconnect(attemptId);
    server.pauseForApproval(remoteJobHandle, approval);
    await coordinator.reconcileOnReconnect(attemptId);
    expect(await coordinator.cancelAttempt(attemptId, attemptGeneration, "withdrawn"))
      .toEqual({ cancelled: true, state: "cancelled" });
    expect(workers.getJob(jobId)?.state).toBe("cancelled");
    expect(workers.getAttempt(attemptId)).toMatchObject({ lastEventSeq: 3, resultSummary: { reason: "withdrawn" } });
    expect(() => server.resolveApproval(remoteJobHandle, approval.approvalId, true)).toThrow();
    expect(gateway.claimPendingInbox(1)?.payload).toMatchObject({ state: "cancelled" });
    expect(gateway.claimPendingInbox(1)).toBeUndefined();
  });
});

describe("scoped BotMessageSearch", () => {
  let core: CoreDatabase;
  let search: BotMessageSearch;
  const owner = { conversationId: "chat", principalKind: "owner", query: "needle" } as const;
  const timestamp = (i: number) => new Date(1700000000000 + i).toISOString();

  beforeEach(() => {
    core = new CoreDatabase(":memory:");
    core.db.exec(`
      INSERT INTO conversations (id, kind, name, created_at, updated_at)
      VALUES ('chat', 'direct', 'Chat', 'now', 'now'), ('other', 'direct', 'Other', 'now', 'now')
    `);
    search = new BotMessageSearch(core);
  });
  afterEach(() => core.close());

  function message(i: number, text: string, options: {
    conversation?: string; slot?: string; botId?: string; sender?: "me" | "bot" | "system"; time?: number;
  } = {}) {
    core.db.prepare(`
      INSERT INTO messages (id, conversation_id, session_slot, sender, sender_bot_id, text, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(`m${i}`, options.conversation ?? "chat", options.slot ?? "workspace", options.sender ?? "me",
      options.botId ?? null, text, timestamp(options.time ?? i));
  }

  it.each(["member", "teammate", "external", "external_untrusted", "automation", "connector"] as const)(
    "denies %s before any query, including a blank query", (principalKind) => {
      message(1, "private needle");
      const prepare = vi.spyOn(core.db, "prepare");
      for (const query of ["needle", ""]) {
        expect(() => search.search({ ...owner, query, principalKind, turnId: "turn" })).toThrow(ScopeDeniedThisTurnError);
      }
      expect(prepare).not.toHaveBeenCalled();
    },
  );

  it("isolates conversations and session slots and applies sender and bot filters", () => {
    message(1, "Needle for me");
    message(2, "needle from A", { sender: "bot", botId: "A" });
    message(3, "needle from B", { sender: "bot", botId: "B" });
    message(4, "external needle", { slot: "ext:1" });
    message(5, "other private needle", { conversation: "other", sender: "bot", botId: "A" });
    message(6, "other external needle", { conversation: "other", slot: "ext:1" });
    expect(search.search(owner).map((hit) => hit.id)).toEqual(["m3", "m2", "m1"]);
    expect(search.search({ ...owner, sender: "bot" }).map((hit) => hit.id)).toEqual(["m3", "m2"]);
    expect(search.search({ ...owner, botId: "A" })).toEqual([{
      id: "m2", sender: "bot", senderBotId: "A", conversationId: "chat",
      snippet: "needle from A", sessionSlot: "workspace", createdAt: timestamp(2),
    }]);
    expect(search.search({ ...owner, botId: "A", sender: "me" })).toEqual([]);
    expect(search.search({ ...owner, sessionSlot: "ext:1" }).map((hit) => hit.id)).toEqual(["m4"]);
    expect(search.search({ ...owner, conversationId: "chat' OR 1=1 --" })).toEqual([]);
  });

  it("matches LIKE metacharacters and quotes literally", () => {
    message(1, "100% done");
    message(2, "under_score");
    message(3, "path\\name");
    message(4, "100x underXscore pathname");
    message(5, "' OR 1=1 --");
    for (const [query, id] of [["%", "m1"], ["_", "m2"], ["\\", "m3"], ["' OR 1=1 --", "m5"]]) {
      expect(search.search({ ...owner, query }).map((hit) => hit.id)).toEqual([id]);
    }
    expect(search.search({ ...owner, query: "  " })).toEqual([]);
    expect(search.search({ ...owner, query: "\0" })).toEqual([]);
  });

  it("orders by timestamp and sequence, paginates strictly before the cursor and bounds limits", () => {
    for (let i = 0; i < 60; i++) message(i, "needle");
    message(60, "needle", { time: 59 });
    expect(search.search(owner)).toHaveLength(20);
    expect(search.search({ ...owner, limit: 500 })).toHaveLength(50);
    expect(search.search({ ...owner, limit: -1 })).toHaveLength(1);
    const first = search.search({ ...owner, limit: 2 });
    expect(first.map((hit) => hit.id)).toEqual(["m60", "m59"]);
    const next = search.search({ ...owner, beforeTimestamp: first[1].createdAt, limit: 2 });
    expect(next.map((hit) => hit.id)).toEqual(["m58", "m57"]);
  });

  it("returns only a bounded snippet around a late case-insensitive hit without splitting emoji", () => {
    message(1, "甲".repeat(700) + "NEEDLE" + "乙".repeat(800));
    message(2, "🌍".repeat(600) + "Needle" + "🌍".repeat(500));
    message(3, "needle!" + "🌍".repeat(500));
    const hits = search.search(owner);
    expect(hits).toHaveLength(3);
    for (const hit of hits) {
      expect(hit.snippet).toMatch(/needle/i);
      expect(hit.snippet.length).toBeLessThanOrEqual(400);
      expect(Buffer.from(hit.snippet).toString()).toBe(hit.snippet);
      expect(hit).not.toHaveProperty("text");
    }
  });
});

it.each(["remote-worker-protocol.ts", "bot-message-search.ts"])("%s has no desktop dependency", (name) => {
  const source = readFileSync(join(import.meta.dirname, name), "utf8");
  expect(source).not.toMatch(/\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["'`]electron(?:\/|["'`])/u);
});
