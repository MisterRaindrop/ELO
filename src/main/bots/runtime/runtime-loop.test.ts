import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CoreDatabase } from "../../core/database";
import { BudgetStore } from "./budget-store";
import { ChannelGateway } from "./channel-gateway";
import { BotRuntimeLogger } from "./runtime-logger";
import { BotRuntimeLoop, type BotRuntimeLoopOptions, type ClaimedInboxItem } from "./runtime-loop";
import { StaleExecutionEpochError } from "./runtime-owner";
import { TaskRunEngine } from "./task-run-engine";
import { WaitEngine } from "./wait-engine";
import { WorkerDispatcher } from "./worker-dispatcher";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

function fixture(options: Partial<BotRuntimeLoopOptions> = {}) {
  const core = new CoreDatabase(":memory:");
  onTestFinished(() => core.close());
  const budgets = new BudgetStore(core);
  const budget = budgets.ensureBudget({ rootKind: "item", rootId: "item" });
  const waitEngine = new WaitEngine(core);
  const channelGateway = new ChannelGateway(core);
  const taskRunEngine = new TaskRunEngine(core);
  const workerDispatcher = new WorkerDispatcher(core, channelGateway, () => 100);
  const logger = new BotRuntimeLogger();
  const owner = { epoch: 3 };
  const loop = new BotRuntimeLoop({
    core, ownerEpoch: () => owner.epoch, waitEngine, channelGateway, taskRunEngine, workerDispatcher, logger, ...options,
  });
  function running(ownerEpoch: number) {
    const { taskRunId } = taskRunEngine.createTaskRun({
      botId: "bot", conversationId: "chat", sessionId: "session", rootBudgetId: budget.id, ownerEpoch,
    });
    taskRunEngine.transition(taskRunId, "ready");
    taskRunEngine.transition(taskRunId, "running");
    return taskRunId;
  }
  function arm(deadlineAt: number) {
    core.db.exec(`INSERT INTO bot_items (uid, number, owner_bot_id, conversation_id, title, status,
      last_activity_at, created_at, updated_at) VALUES ('item', 1, 'bot', 'chat', 'CI', 'waiting', 1, 1, 1)`);
    return waitEngine.arm({
      itemUid: "item", botId: "bot", conversationId: "chat", budgetId: budget.id,
      triggerKind: "deadline", deadlineAt, prompt: "Check CI", replyPlace: { kind: "item_only" },
    });
  }
  function ingest(dedupeKey: string) {
    return channelGateway.ingest({
      source: "webhook", externalKey: "chat", actor: { id: "user", kind: "external" }, dedupeKey,
    }).inboxId;
  }
  function enqueue(operationId: string) {
    return workerDispatcher.enqueueJob({
      operationId, parentTurnId: "parent", parentConversationId: "chat", botId: "bot", budgetId: budget.id,
      hostId: "worker-host", repoCwd: "/repo", prompt: "Run tests",
    }).job;
  }
  const inbox = (id: string) => core.db.prepare("SELECT * FROM channel_inbox WHERE id = ?").get(id);
  return {
    core, loop, owner, logger, waitEngine, taskRunEngine, channelGateway, workerDispatcher,
    running, arm, ingest, enqueue, inbox,
  };
}

const success = { state: "succeeded", summary: { tests: 12 } } as const;
const idle = { skipped: false, sweptWaits: 0, processedInbox: 0, startedWorkers: 0 };

describe("BotRuntimeLoop", () => {
  it("reconciles only active runs from older epochs, once", async () => {
    const { loop, running, taskRunEngine: runs } = fixture();
    const stale = running(1);
    const resuming = running(2);
    const { version } = runs.transition(resuming, "waiting_user");
    expect(runs.claimResume({
      taskRunId: resuming, expectedVersion: version, source: "user_continue", ownerEpoch: 2,
    })?.state).toBe("resume_claimed");
    const waiting = running(1);
    runs.transition(waiting, "waiting_event");
    const current = running(3);
    const newer = running(4);
    expect(await loop.reconcileOnStart()).toEqual({ reconciledTaskRuns: 2 });
    expect([stale, resuming, waiting, current, newer].map(id => runs.get(id)?.state))
      .toEqual(["reconciling", "reconciling", "waiting_event", "running", "running"]);
    expect(await loop.reconcileOnStart()).toEqual({ reconciledTaskRuns: 0 });
  });

  it("redelivers an interrupted worker report exactly once at startup", async () => {
    const { core, loop, enqueue } = fixture();
    const previous = new WorkerDispatcher(core, { async ingest() { throw new Error("offline"); } });
    const job = enqueue("orphan");
    previous.claimNextRequested();
    const attempt = previous.startAttempt(job.jobId, { hostId: job.hostId });
    await expect(previous.completeAttempt(job.jobId, attempt.attemptId, success)).rejects.toThrow("offline");
    expect(core.db.prepare("SELECT 1 FROM channel_inbox").get()).toBeUndefined();
    await loop.reconcileOnStart();
    await loop.reconcileOnStart();
    expect(core.db.prepare("SELECT source, dedupe_key FROM channel_inbox").all())
      .toEqual([{ source: "worker_report", dedupe_key: `worker:${attempt.attemptId}:done` }]);
  });

  it("fires a deadline and completes its wake in the same tick", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const onInboxItem = vi.fn();
    const { loop, arm, waitEngine, inbox } = fixture({ onInboxItem });
    const wait = arm(1001);
    expect(await loop.tickOnce()).toEqual(idle);
    vi.setSystemTime(1001);
    expect(await loop.tickOnce()).toEqual({ ...idle, sweptWaits: 1, processedInbox: 1 });
    const deliveryId = waitEngine.get(wait.id)!.wakeDeliveryId!;
    expect(onInboxItem.mock.calls[0][0]).toMatchObject({
      id: deliveryId, source: "wait", state: "accepted", payload: { waitId: wait.id, trigger: "deadline" },
    });
    expect(inbox(deliveryId)).toMatchObject({ state: "completed", consumer_epoch: 3, attempt_count: 1 });
    expect(await loop.tickOnce()).toEqual(idle);
    expect(onInboxItem).toHaveBeenCalledTimes(1);
  });

  it("respects the inbox limit and preserves a turn dispatched by the handler", async () => {
    const { loop, channelGateway, ingest, inbox } = fixture({
      maxInboxPerTick: 1,
      onInboxItem(item) { channelGateway.markInboxDispatched(item.id, "real-turn", item.consumerEpoch); },
    });
    const first = ingest("first");
    const next = ingest("next");
    expect(await loop.tickOnce()).toEqual({ ...idle, processedInbox: 1 });
    expect(inbox(first)).toMatchObject({ state: "completed", turn_id: "real-turn" });
    expect(inbox(next)).toMatchObject({ state: "received", attempt_count: 0 });
  });

  it("does not claim either queue without its handler", async () => {
    const { loop, enqueue, ingest, inbox, workerDispatcher } = fixture();
    const id = ingest("pending");
    const { jobId } = enqueue("pending");
    expect(await loop.tickOnce()).toEqual(idle);
    expect(inbox(id)?.state).toBe("received");
    expect(workerDispatcher.getJob(jobId)?.state).toBe("requested");
  });

  it("runs the claimed job and delivers its report for the following tick", async () => {
    const received: ClaimedInboxItem[] = [];
    const onWorkerJob = vi.fn(async () => success);
    const { loop, enqueue, workerDispatcher, core, inbox } = fixture({
      onWorkerJob, onInboxItem(item) { received.push(item); },
    });
    const { jobId, hostId } = enqueue("tests");
    expect(await loop.tickOnce()).toEqual({ ...idle, startedWorkers: 1 });
    await setImmediate();
    expect(onWorkerJob).toHaveBeenCalledWith(expect.objectContaining({ jobId, hostId }));
    const attemptId = workerDispatcher.getJob(jobId)!.activeAttemptId!;
    expect(workerDispatcher.getAttempt(attemptId)).toMatchObject({
      jobId, hostId, state: "succeeded", resultSummary: success.summary,
    });
    expect(received).toEqual([]);
    expect(core.db.prepare("SELECT source, state FROM channel_inbox").all())
      .toEqual([{ source: "worker_report", state: "received" }]);
    expect(await loop.tickOnce()).toEqual({ ...idle, processedInbox: 1 });
    expect(received).toMatchObject([{ source: "worker_report", payload: { jobId, attemptId, ...success } }]);
    expect(inbox(received[0].id)?.state).toBe("completed");
  });

  it("keeps two FIFO workers in flight across ticks and releases slots on cancellation", async () => {
    const blocked = gate();
    const started: string[] = [];
    const { loop, enqueue, workerDispatcher } = fixture({
      async onWorkerJob(job) {
        started.push(job.operationId);
        await blocked.wait;
        return { state: "cancelled", summary: {} };
      },
    });
    const jobs = ["a", "b", "c"].map(enqueue);
    expect(await loop.tickOnce()).toEqual({ ...idle, startedWorkers: 2 });
    expect(await loop.tickOnce()).toEqual(idle);
    expect(started).toEqual(["a", "b"]);
    expect(jobs.map(job => workerDispatcher.getJob(job.jobId)?.state)).toEqual(["running", "running", "requested"]);
    blocked.open();
    await setImmediate();
    expect(await loop.tickOnce()).toEqual({ ...idle, startedWorkers: 1 });
    await loop.stop();
    expect(started).toEqual(["a", "b", "c"]);
    expect(jobs.map(job => workerDispatcher.getJob(job.jobId)?.state)).toEqual(["cancelled", "cancelled", "cancelled"]);
  });

  it("flushes a failed first report delivery and frees the configured worker slot", async () => {
    const { loop, channelGateway, enqueue, workerDispatcher, core } = fixture({
      maxConcurrentWorkers: 1, onWorkerJob: async () => success,
    });
    const first = enqueue("first");
    const second = enqueue("second");
    const ingest = vi.spyOn(channelGateway, "ingest").mockImplementationOnce(() => { throw new Error("offline"); });
    expect(await loop.tickOnce()).toEqual({ ...idle, startedWorkers: 1 });
    await setImmediate();
    expect(ingest).toHaveBeenCalledTimes(2);
    expect(workerDispatcher.getJob(first.jobId)?.state).toBe("succeeded");
    expect(workerDispatcher.getJob(second.jobId)?.state).toBe("requested");
    expect(core.db.prepare("SELECT source FROM channel_inbox").all()).toEqual([{ source: "worker_report" }]);
    expect(await loop.tickOnce()).toEqual({ ...idle, startedWorkers: 1 });
    await loop.stop();
    expect(workerDispatcher.getJob(second.jobId)?.state).toBe("succeeded");
  });

  it("does not commit a late worker result under a different owner", async () => {
    const blocked = gate();
    const { loop, enqueue, owner, workerDispatcher, core, logger } = fixture({
      async onWorkerJob() { await blocked.wait; return success; },
    });
    const { jobId } = enqueue("slow");
    expect(await loop.tickOnce()).toEqual({ ...idle, startedWorkers: 1 });
    owner.epoch++;
    blocked.open();
    await loop.stop();
    expect(workerDispatcher.getJob(jobId)?.state).toBe("running");
    expect(core.db.prepare("SELECT 1 FROM channel_inbox").get()).toBeUndefined();
    expect(logger.recent()).toMatchObject([{ level: "warn", context: { jobId, error: expect.stringContaining("epoch 3") } }]);
  });

  it("skips overlapping ticks and waits for the current delivery on stop", async () => {
    const blocked = gate();
    const entered = gate();
    const { loop, ingest, inbox } = fixture({
      onInboxItem() { entered.open(); return blocked.wait; },
    });
    const id = ingest("slow");
    const tick = loop.tickOnce();
    await entered.wait;
    expect(await loop.tickOnce()).toEqual({ skipped: true });
    const stopped = vi.fn();
    const stopping = loop.stop().then(stopped);
    await setImmediate();
    expect(stopped).not.toHaveBeenCalled();
    blocked.open();
    await stopping;
    expect(await tick).toEqual({ ...idle, processedInbox: 1 });
    expect(inbox(id)?.state).toBe("completed");
  });

  it("isolates handler errors, reports a failed attempt and retries accepted work only in a new epoch", async () => {
    const { loop, owner, ingest, enqueue, inbox, workerDispatcher, logger } = fixture({
      onInboxItem(item) {
        if (item.dedupeKey === "bad" && item.attemptCount === 1) throw new Error("bad input");
      },
      async onWorkerJob() { throw new Error("worker crashed"); },
    });
    const first = ingest("bad");
    const next = ingest("good");
    const { jobId } = enqueue("fail");
    expect(await loop.tickOnce()).toEqual({ ...idle, processedInbox: 1, startedWorkers: 1 });
    await setImmediate();
    expect(logger.recent()).toContainEqual(expect.objectContaining({ level: "warn", context: { inboxId: first, error: "bad input" } }));
    expect(inbox(next)?.state).toBe("completed");
    const attemptId = workerDispatcher.getJob(jobId)!.activeAttemptId!;
    expect(workerDispatcher.getAttempt(attemptId)).toMatchObject({ state: "failed", resultSummary: { error: "worker crashed" } });
    expect(await loop.tickOnce()).toEqual({ ...idle, processedInbox: 1 });
    expect(inbox(first)).toMatchObject({ state: "accepted", attempt_count: 1 });
    owner.epoch++;
    expect(await loop.tickOnce()).toEqual({ ...idle, processedInbox: 1 });
    expect(inbox(first)).toMatchObject({ state: "completed", attempt_count: 2 });
  });

  it("skips a stale epoch before sweeping and fences an ownership change during delivery", async () => {
    const ownerEpoch = vi.fn(() => 3).mockImplementationOnce(() => { throw new StaleExecutionEpochError(2); });
    const { loop, logger, arm, waitEngine, inbox, enqueue, workerDispatcher } = fixture({
      ownerEpoch, onInboxItem() { ownerEpoch.mockReturnValue(4); }, onWorkerJob: async () => success,
    });
    const wait = arm(1);
    const { jobId } = enqueue("held");
    expect(await loop.tickOnce()).toEqual({ skipped: true });
    expect(waitEngine.get(wait.id)?.state).toBe("armed");
    expect(await loop.tickOnce()).toEqual({ skipped: true });
    expect(inbox(waitEngine.get(wait.id)!.wakeDeliveryId!)).toMatchObject({ state: "accepted", consumer_epoch: 3 });
    expect(workerDispatcher.getJob(jobId)?.state).toBe("requested");
    expect(logger.recent().map(entry => entry.level)).toEqual(["warn", "warn"]);
  });

  it("starts one unref'ed interval after recovery and prevents a late start after stop", async () => {
    vi.useFakeTimers();
    const { loop, running, taskRunEngine, ingest, inbox } = fixture({ onInboxItem() {} });
    const intervals = vi.spyOn(globalThis, "setInterval");
    const stale = running(1);
    const id = ingest("scheduled");
    const starting = loop.start();
    expect(loop.start()).toBe(starting);
    expect(intervals).not.toHaveBeenCalled();
    await starting;
    expect(taskRunEngine.get(stale)?.state).toBe("reconciling");
    await loop.start();
    expect(intervals).toHaveBeenCalledTimes(1);
    expect(intervals.mock.results[0].value.hasRef()).toBe(false);
    await vi.advanceTimersByTimeAsync(1999);
    expect(inbox(id)?.state).toBe("received");
    await vi.advanceTimersByTimeAsync(1);
    expect(inbox(id)?.state).toBe("completed");
    await loop.stop();
    const restarting = loop.start();
    await loop.stop();
    await restarting;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("has no Electron imports", () => {
    const source = readFileSync(new URL("./runtime-loop.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["'`]electron(?:\/|["'`])/u);
  });
});
