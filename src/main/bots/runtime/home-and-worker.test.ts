import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreDatabase } from "../../core/database";
import { exportBotHome, importBotHomeChanges, resolveBotHomeDir, type BotHomeSnapshot } from "./bot-home";
import { BudgetStore } from "./budget-store";
import { ChannelGateway } from "./channel-gateway";
import { WorkerDispatcher, type EnqueueJobInput } from "./worker-dispatcher";

const snapshot: BotHomeSnapshot = {
  botId: "12345678-1234-4321-abcd-000000000001", profileName: "dev", version: 7, name: "Review / 助手",
  soul: "# Reviewer\nCheck the tests.\n", memories: ["Use TypeScript", "回复用中文"],
};
const marker = ".moshi-bot-home.json";

describe("Bot Home projection", () => {
  let root: string;
  let home: string;
  const readChanges = () => importBotHomeChanges(home, snapshot.botId, snapshot.profileName);
  beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), "moshi-bot-home-"));
    home = resolveBotHomeDir({ ...snapshot, homeRoot: root, appName: "ELO Dev" });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("isolates profile paths, hashes the exact Markdown and proposes only edits against the exported revision", () => {
    expect(home).toBe(join(root, "ELO Dev", "bots", "12345678-review-助手"));
    expect(resolveBotHomeDir({ ...snapshot, homeRoot: root, appName: "ELO" })).not.toBe(home);
    expect(() => resolveBotHomeDir({ ...snapshot, homeRoot: root, appName: "../elsewhere" })).toThrow();
    exportBotHome(home, snapshot);
    expect(readdirSync(home).sort()).toEqual([marker, "MEMORY.md", "SOUL.md"]);
    const { botId, profileName, version } = snapshot;
    const metadata = readFileSync(join(home, marker), "utf8");
    const hashes = JSON.parse(metadata);
    expect(hashes).toMatchObject({ botId, profileName, version });
    for (const file of ["SOUL.md", "MEMORY.md"]) {
      expect(hashes.checksums[file]).toBe(createHash("sha256").update(readFileSync(join(home, file))).digest("hex"));
    }
    const base = { botId, profileName, baseVersion: version };
    expect(readChanges()).toEqual(base);
    writeFileSync(join(home, "SOUL.md"), "New soul");
    expect(readChanges()).toEqual({ ...base, soul: "New soul" });
    writeFileSync(join(home, "MEMORY.md"), "- First\r\n- 第二条\r\n");
    expect(readChanges()).toEqual({ ...base, soul: "New soul", memories: ["First", "第二条"] });
    expect(readFileSync(join(home, marker), "utf8")).toBe(metadata);
    exportBotHome(home, { ...snapshot, version: 8, soul: "New soul", memories: ["First", "第二条"] });
    expect(readChanges()).toEqual({ ...base, baseVersion: 8 });
    expect(() => exportBotHome(home, snapshot)).toThrow(/stale/i);
    writeFileSync(join(home, "MEMORY.md"), "");
    expect(readChanges()).toEqual({ ...base, baseVersion: 8, memories: [] });
  });

  it("refuses a short-id collision, a different profile, and adoption after the marker disappears", () => {
    exportBotHome(home, snapshot);
    for (const other of [{ ...snapshot, botId: snapshot.botId + "2" }, { ...snapshot, profileName: "prod" }]) {
      expect(() => importBotHomeChanges(home, other.botId, other.profileName)).toThrow(/ownership/);
      expect(() => exportBotHome(home, { ...other, soul: "overwrite" })).toThrow(/ownership/);
    }
    unlinkSync(join(home, marker));
    expect(() => exportBotHome(home, snapshot)).toThrow(/ownership/);
    expect(readFileSync(join(home, "SOUL.md"), "utf8")).toBe(snapshot.soul);
  });

  it("rejects a partially published revision until the same SQLite owner re-exports", () => {
    exportBotHome(home, snapshot);
    const path = join(home, marker);
    const previous = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...previous, publishing: true, version: 8 }));
    writeFileSync(join(home, "SOUL.md"), "Half published");
    expect(readChanges).toThrow(/incomplete/i);
    expect(() => exportBotHome(home, { ...snapshot, version: 8, profileName: "prod" })).toThrow(/ownership/);
    exportBotHome(home, { ...snapshot, version: 8 });
    expect(readChanges()).toEqual({ botId: snapshot.botId, profileName: snapshot.profileName, baseVersion: 8 });
    expect(readFileSync(join(home, "SOUL.md"), "utf8")).toBe(snapshot.soul);
  });

  it.each(["SOUL.md", "MEMORY.md", marker])("blocks symlink reads and replacements of %s before publishing any file", (file) => {
    exportBotHome(home, snapshot);
    const outside = join(root, "outside");
    const target = join(home, file);
    writeFileSync(outside, readFileSync(target));
    const before = readFileSync(outside);
    unlinkSync(target);
    symlinkSync(outside, target);
    expect(readChanges).toThrow(/symlink/);
    expect(() => exportBotHome(home, { ...snapshot, soul: "changed", version: 8 })).toThrow(/symlink/);
    expect(readFileSync(outside)).toEqual(before);
    expect(readFileSync(join(home, "SOUL.md"), "utf8")).toBe(snapshot.soul);
  });

  it("rejects linked ancestors before mkdir, including a link to an otherwise valid home", () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(root, "ELO Dev"), "dir");
    expect(() => exportBotHome(home, snapshot)).toThrow(/symlink/);
    expect(existsSync(join(outside, "bots"))).toBe(false);
    exportBotHome(join(outside, "bots", "12345678-review-助手"), snapshot);
    expect(readChanges).toThrow(/symlink/);
  });

  it("rejects extra fields and credentials in both directions, without creating a partial export", () => {
    for (const extra of [{ apiKey: "hidden" }, { soul: "accessToken: hidden" }, { memories: ["密码：hidden"] }]) {
      expect(() => exportBotHome(home, { ...snapshot, ...extra })).toThrow();
      expect(existsSync(home)).toBe(false);
    }
    exportBotHome(home, snapshot);
    writeFileSync(join(home, "MEMORY.md"), "- password=hidden\n");
    expect(readChanges).toThrow(/credential/);
    writeFileSync(join(home, "MEMORY.md"), "- fine\n");
    writeFileSync(join(home, "SOUL.md"), ["-----BEGIN", "PRIVATE", "KEY-----"].join(" "));
    expect(readChanges).toThrow(/credential/);
  });

  it("rejects invalid UTF-8, control characters, excessive lengths, malformed bullets and invalid manifests", () => {
    exportBotHome(home, snapshot);
    for (const value of [Buffer.from([255]), "a\0b", "x".repeat(20_001), "x".repeat(80_001)]) {
      writeFileSync(join(home, "SOUL.md"), value);
      expect(readChanges).toThrow();
    }
    writeFileSync(join(home, "SOUL.md"), snapshot.soul);
    for (const value of ["no bullet", "- ", "- " + "x".repeat(501), "- entry\n".repeat(201)]) {
      writeFileSync(join(home, "MEMORY.md"), value);
      expect(readChanges).toThrow();
    }
    writeFileSync(join(home, "MEMORY.md"), "");
    const data = JSON.parse(readFileSync(join(home, marker), "utf8"));
    for (const change of [{ version: -1 }, { checksums: { ...data.checksums, "SOUL.md": "invalid" } }, { token: "x" }]) {
      writeFileSync(join(home, marker), JSON.stringify({ ...data, ...change }));
      expect(readChanges).toThrow();
    }
  });
});

describe("WorkerDispatcher with v44 SQLite and ChannelGateway", () => {
  let core: CoreDatabase;
  let gateway: ChannelGateway;
  let workers: WorkerDispatcher;
  let input: EnqueueJobInput;
  const host = { hostId: "moshi-core", executionId: "execution-1", remoteJobHandle: "handle-1" };
  const success = { state: "succeeded", summary: { tests: 12 } } as const;

  beforeEach(() => {
    core = new CoreDatabase(":memory:");
    gateway = new ChannelGateway(core);
    workers = new WorkerDispatcher(core, gateway, () => 123);
    const budget = new BudgetStore(core).ensureBudget({ rootKind: "owner_turn", rootId: "turn" });
    input = {
      operationId: "op", botId: "bot", budgetId: budget.id, parentTurnId: "turn", parentConversationId: "chat",
      repoCwd: "/repo", prompt: "Run tests", lockedProvider: "codex", lockedModel: "gpt", lockedEffort: "high",
    };
  });
  afterEach(() => core.close());

  function assigned(): string {
    const { job } = workers.enqueueJob(input);
    expect(workers.claimNextRequested()).toMatchObject([{ jobId: job.jobId, state: "assigned" }]);
    return job.jobId;
  }

  it("returns immediately, claims FIFO once across dispatchers and keeps the original model after a parent switch", async () => {
    const first = workers.enqueueJob(input);
    expect(first).toMatchObject({ created: true, job: { ...input, state: "requested", version: 1, activeAttemptId: null } });
    expect(core.db.prepare("SELECT 1 FROM worker_attempts").get()).toBeUndefined();
    const second = workers.enqueueJob({ ...input, operationId: "op2" }).job;
    const reopened = new WorkerDispatcher(core);
    expect(reopened.enqueueJob(input)).toEqual({ job: first.job, created: false });
    expect(() => reopened.enqueueJob({ ...input, botId: "another" })).toThrow();
    expect(() => workers.claimNextRequested(-1)).toThrow();
    expect(reopened.claimNextRequested(2).map((job) => job.jobId)).toEqual([first.job.jobId, second.jobId]);
    expect(workers.claimNextRequested()).toEqual([]);
    const { jobId } = first.job;
    const attempt = workers.startAttempt(jobId, host);
    expect(attempt).toMatchObject({ ...host, jobId, state: "running", attemptNumber: 1, attemptGeneration: 1 });
    const locked = { lockedProvider: input.lockedProvider, lockedModel: input.lockedModel, lockedEffort: input.lockedEffort };
    Object.assign(input, { lockedProvider: "claude", lockedModel: "sonnet", lockedEffort: "low" });
    expect(reopened.enqueueJob(input)).toMatchObject({ created: false, job: {
      jobId, ...locked, state: "running", activeAttemptId: attempt.attemptId, version: 4,
    } });
    expect(() => workers.startAttempt(jobId, host)).toThrow();
    await workers.completeAttempt(jobId, attempt.attemptId, success);
    expect(reopened.getJob(jobId)).toMatchObject({ ...locked, state: "succeeded" });
    const next = { ...input, operationId: "next" };
    expect(workers.enqueueJob(next).job).toMatchObject(next);
  });

  it("rolls back an invalid lease, numbers attempts from the stored maximum and records starting failures", async () => {
    const jobId = assigned();
    expect(() => workers.beginAttempt(jobId, { ...host, leaseId: "missing" })).toThrow();
    expect(workers.getJob(jobId)).toMatchObject({ activeAttemptId: null, state: "assigned" });
    expect(core.db.prepare("SELECT 1 FROM worker_attempts").get()).toBeUndefined();
    core.db.prepare(`INSERT INTO worker_attempts (attempt_id, job_id, attempt_number, host_id, state, started_at)
      VALUES ('previous', ?, 3, 'moshi-core', 'failed', 1)`).run(jobId);
    const attempt = workers.beginAttempt(jobId, host);
    expect(attempt).toMatchObject({ attemptNumber: 4, state: "starting" });
    await expect(workers.markAttemptStartFailed(jobId, "previous", "stale")).rejects.toThrow();
    await workers.markAttemptStartFailed(jobId, attempt.attemptId, new Error("preflight rejected"));
    expect(workers.getAttempt(attempt.attemptId)).toMatchObject({
      state: "failed", finishedAt: 123, resultSummary: { error: "preflight rejected" },
    });
    expect(workers.getJob(jobId)?.state).toBe("failed");
    expect(() => workers.markAttemptRunning(jobId, attempt.attemptId)).toThrow();
    expect(gateway.claimPendingInbox(1)?.payload).toMatchObject({ state: "failed" });
  });

  it.each(["assigned", "starting", "running", "cancelling"])("reconciles a disconnect from %s without another attempt", async (phase) => {
    const jobId = assigned();
    const attemptId = phase === "assigned" ? "submitted-id" : phase === "starting"
      ? workers.beginAttempt(jobId, host).attemptId : workers.startAttempt(jobId, host).attemptId;
    if (phase === "cancelling") workers.requestCancel(jobId);
    expect(workers.markDisconnected(jobId, attemptId)).toMatchObject({ attemptId, state: "disconnected" });
    expect(workers.getJob(jobId)).toMatchObject({ activeAttemptId: attemptId, state: "disconnected" });
    expect(() => workers.startAttempt(jobId, host)).toThrow();
    expect(() => workers.beginReconciling(jobId, "wrong-id")).toThrow();
    await expect(workers.completeAttempt(jobId, attemptId, success)).rejects.toThrow();
    const reopened = new WorkerDispatcher(core, gateway);
    expect(reopened.beginReconciling(jobId, attemptId).state).toBe("reconciling");
    await reopened.reconcileAttempt(jobId, attemptId, { ...success, lastEventSeq: 17 });
    expect(reopened.getJob(jobId)?.state).toBe("succeeded");
    expect(reopened.getAttempt(attemptId)).toMatchObject({ lastEventSeq: 17, state: "succeeded", resultSummary: success.summary });
    expect(core.db.prepare("SELECT attempt_id FROM worker_attempts").all()).toEqual([{ attempt_id: attemptId }]);
    expect(gateway.claimPendingInbox(1)).toMatchObject({ source: "worker_report", dedupeKey: `worker:${attemptId}:done` });
  });

  it.each(["unknown", "failed"] as const)("can resume running and later reconcile to %s without rewinding the cursor", async (state) => {
    const jobId = assigned();
    const { attemptId } = workers.startAttempt(jobId, host);
    workers.markDisconnected(jobId, attemptId);
    workers.beginReconciling(jobId, attemptId);
    await workers.reconcileAttempt(jobId, attemptId, { state: "running", lastEventSeq: 11 });
    expect(workers.getJob(jobId)?.state).toBe("running");
    workers.markDisconnected(jobId, attemptId);
    workers.beginReconciling(jobId, attemptId);
    await expect(workers.reconcileAttempt(jobId, attemptId, { state, lastEventSeq: 10 })).rejects.toThrow();
    expect(workers.getJob(jobId)?.state).toBe("reconciling");
    const result = await workers.reconcileAttempt(jobId, attemptId, { state });
    expect(result).toMatchObject({ state, lastEventSeq: 11, finishedAt: state === "unknown" ? null : 123 });
    expect(workers.getJob(jobId)?.state).toBe(state);
    expect(() => workers.startAttempt(jobId, host)).toThrow();
    if (state === "unknown") expect(gateway.claimPendingInbox(1)).toBeUndefined();
  });

  it("requires cancellation first and can finish without a gateway", async () => {
    workers = new WorkerDispatcher(core);
    const jobId = assigned();
    const { attemptId } = workers.startAttempt(jobId, host);
    const cancelled = { state: "cancelled", summary: { reason: "user" } } as const;
    await expect(workers.completeAttempt(jobId, attemptId, cancelled)).rejects.toThrow();
    expect(workers.requestCancel(jobId).state).toBe("cancelling");
    await workers.completeAttempt(jobId, attemptId, cancelled);
    expect(workers.getJob(jobId)?.state).toBe("cancelled");
    expect(gateway.claimPendingInbox(1)).toBeUndefined();
  });

  it("commits before asynchronous delivery and never replaces or republishes a repeated completion", async () => {
    const jobId = assigned();
    const { attemptId } = workers.startAttempt(jobId, host);
    const ingest = vi.spyOn(gateway, "ingest");
    const pending = workers.completeAttempt(jobId, attemptId, success);
    expect(workers.getJob(jobId)?.state).toBe("succeeded");
    expect(ingest).not.toHaveBeenCalled();
    await Promise.all([pending, workers.completeAttempt(jobId, attemptId, success)]);
    const replay = new WorkerDispatcher(core, gateway);
    await replay.completeAttempt(jobId, attemptId, { state: "succeeded", summary: { tests: 0 } });
    await expect(replay.completeAttempt(jobId, attemptId, { state: "failed", summary: {} })).rejects.toThrow();
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(gateway.claimPendingInbox(1)).toMatchObject({
      source: "worker_report", dedupeKey: `worker:${attemptId}:done`, externalKey: "chat",
      actor: { kind: "automation", id: `worker:${jobId}` },
      payload: { jobId, attemptId, botId: "bot", parentConversationId: "chat", parentTurnId: "turn",
        budgetId: input.budgetId, state: "succeeded", summary: success.summary },
    });
    expect(gateway.claimPendingInbox(1)).toBeUndefined();
    expect(replay.getAttempt(attemptId)?.resultSummary).toEqual(success.summary);
  });

  it.each([false, true])("recovers an interrupted report after restart (inbox committed: %s)", async (committed) => {
    const jobId = assigned();
    const { attemptId } = workers.startAttempt(jobId, host);
    const ingest = gateway.ingest.bind(gateway);
    vi.spyOn(gateway, "ingest").mockImplementationOnce((envelope) => {
      if (committed) ingest(envelope);
      throw new Error("lost ACK");
    });
    await expect(workers.completeAttempt(jobId, attemptId, { state: "failed", summary: {} })).rejects.toThrow("lost ACK");
    expect(workers.getJob(jobId)?.state).toBe("failed");
    const recovered = new WorkerDispatcher(core, new ChannelGateway(core));
    await recovered.flushPendingReports();
    await recovered.flushPendingReports();
    expect(core.db.prepare("SELECT dedupe_key FROM channel_inbox").all()).toEqual([{ dedupe_key: `worker:${attemptId}:done` }]);
  });

  it("keeps a pending report until an asynchronous gateway acknowledges it", async () => {
    const jobId = assigned();
    const { attemptId } = workers.startAttempt(jobId, host);
    const delayed = new WorkerDispatcher(core, { async ingest() { throw new Error("inbox unavailable"); } });
    await expect(delayed.completeAttempt(jobId, attemptId, success)).rejects.toThrow("inbox unavailable");
    expect(gateway.claimPendingInbox(1)).toBeUndefined();
    await workers.flushPendingReports();
    expect(gateway.claimPendingInbox(1)?.dedupeKey).toBe(`worker:${attemptId}:done`);
  });

  it("does not wake a cancelled item when the worker reports late", async () => {
    core.db.exec(`INSERT INTO bot_items (uid, number, owner_bot_id, conversation_id, title, status, last_activity_at, created_at, updated_at)
      VALUES ('item', 1, 'bot', 'chat', 'test', 'working', 1, 1, 1)`);
    input.itemUid = "item";
    const jobId = assigned();
    const { attemptId } = workers.startAttempt(jobId, host);
    core.db.exec("UPDATE bot_items SET status = 'canceled' WHERE uid = 'item'");
    await workers.completeAttempt(jobId, attemptId, success);
    expect(workers.getJob(jobId)?.state).toBe("succeeded");
    expect(gateway.claimPendingInbox(1)).toBeUndefined();
  });
});
