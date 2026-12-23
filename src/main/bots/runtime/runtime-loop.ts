import type { CoreDatabase } from "../../core/database";
import type { ChannelGateway } from "./channel-gateway";
import type { BotRuntimeLogger } from "./runtime-logger";
import { StaleExecutionEpochError } from "./runtime-owner";
import type { TaskRunEngine } from "./task-run-engine";
import type { WaitEngine } from "./wait-engine";
import type { WorkerDispatcher, WorkerJob } from "./worker-dispatcher";

export type ClaimedInboxItem = NonNullable<ReturnType<ChannelGateway["claimPendingInbox"]>>;
type WorkerResult = Parameters<WorkerDispatcher["completeAttempt"]>[2];
type TickResult =
  | { skipped: true }
  | { skipped: false; sweptWaits: number; processedInbox: number; startedWorkers: number };

export interface BotRuntimeLoopOptions {
  core: CoreDatabase;
  ownerEpoch: () => number;
  waitEngine: WaitEngine;
  channelGateway: ChannelGateway;
  taskRunEngine: TaskRunEngine;
  workerDispatcher: WorkerDispatcher;
  logger?: BotRuntimeLogger;
  intervalMs?: number;
  maxInboxPerTick?: number;
  maxConcurrentWorkers?: number;
  onInboxItem?: (item: ClaimedInboxItem) => Promise<void> | void;
  onWorkerJob?: (job: WorkerJob) => Promise<WorkerResult>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class BotRuntimeLoop {
  private startup?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private inFlight?: Promise<TickResult>;
  private readonly workers = new Set<Promise<void>>();

  constructor(private readonly options: BotRuntimeLoopOptions) {}

  async reconcileOnStart(): Promise<{ reconciledTaskRuns: number }> {
    const { core, taskRunEngine, workerDispatcher, ownerEpoch } = this.options;
    const epoch = ownerEpoch();
    const reconciledTaskRuns = core.transaction(() => {
      const rows = core.db.prepare(`
        SELECT task_run_id FROM task_runs WHERE owner_epoch < ? AND state IN (
          'running', 'resume_claimed', 'compacting', 'checkpointing', 'verifying', 'reviewing', 'settling'
        )
      `).all(epoch);
      for (const row of rows) taskRunEngine.reconcileAfterCrash(row.task_run_id as string);
      return rows.length;
    });
    // Report ingestion requires an independent commit.
    await workerDispatcher.flushPendingReports();
    return { reconciledTaskRuns };
  }

  start(): Promise<void> {
    if (this.startup) return this.startup;
    const startup = this.reconcileOnStart().then(() => {
      if (this.startup !== startup) return; // Stopped while reports were being delivered.
      this.timer = setInterval(() => {
        void this.tickOnce().catch((error) => {
          this.options.logger?.error("runtime-loop", "Tick failed", { error: message(error) });
        });
      }, this.options.intervalMs ?? 2000);
      this.timer.unref();
    });
    this.startup = startup;
    void startup.catch((error) => {
      if (this.startup === startup) this.startup = undefined;
      this.options.logger?.error("runtime-loop", "Startup failed", { error: message(error) });
    });
    return startup;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const startup = this.startup;
    this.startup = undefined;
    await Promise.allSettled([startup, this.inFlight]);
    // The last tick may have launched attempts that still need to commit their reports.
    await Promise.allSettled(this.workers);
  }

  tickOnce(): Promise<TickResult> {
    if (this.inFlight) return Promise.resolve({ skipped: true });
    // Publish the guard before invoking even a synchronous, re-entrant callback.
    this.inFlight = Promise.resolve().then(() => this.runTick()).finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }

  private async runTick(): Promise<TickResult> {
    const { ownerEpoch, waitEngine, channelGateway, onInboxItem, maxInboxPerTick = 10, logger } = this.options;
    try {
      const epoch = ownerEpoch();
      const sweptWaits = waitEngine.fireDueDeadlines(Date.now()).filter(result => result.fired).length;
      let processedInbox = 0;
      // Without a consumer, leave messages claimable in this same epoch.
      if (onInboxItem) {
        for (let i = 0; i < maxInboxPerTick; i++) {
          const item = channelGateway.claimPendingInbox(epoch);
          if (!item) break;
          try {
            await onInboxItem(item);
          } catch (error) {
            if (error instanceof StaleExecutionEpochError) throw error;
            logger?.warn("runtime-loop", "Inbox handler failed", { inboxId: item.id, error: message(error) });
            this.assertEpoch(epoch);
            continue;
          }
          this.assertEpoch(epoch);
          if (this.completeInbox(item.id, epoch)) processedInbox++;
        }
      }
      const startedWorkers = this.startWorkers(epoch);
      return { skipped: false, sweptWaits, processedInbox, startedWorkers };
    } catch (error) {
      if (!(error instanceof StaleExecutionEpochError)) throw error;
      logger?.warn("runtime-loop", "Skipping tick after ownership change", { error: error.message });
      return { skipped: true };
    }
  }

  private assertEpoch(epoch: number): void {
    if (this.options.ownerEpoch() !== epoch) throw new StaleExecutionEpochError(epoch);
  }

  private completeInbox(id: string, epoch: number): boolean {
    const { core, channelGateway } = this.options;
    return core.transaction(() => {
      // A handler creating a turn may already have dispatched the item with its real turn id.
      // For inline consumers, use a stable delivery id and commit both transitions together.
      if (!channelGateway.markInboxDispatched(id, `inbox:${id}`, epoch) &&
          !core.db.prepare("SELECT 1 FROM channel_inbox WHERE id = ? AND consumer_epoch = ? AND state = 'dispatched'")
            .get(id, epoch)) return false;
      return channelGateway.markInboxCompleted(id);
    });
  }

  private startWorkers(epoch: number): number {
    const { core, workerDispatcher, onWorkerJob, maxConcurrentWorkers = 2, logger } = this.options;
    const slots = maxConcurrentWorkers - this.workers.size;
    if (!onWorkerJob || slots <= 0) return 0;
    // Commit the FIFO claims with their attempts so a crash cannot strand an assigned job.
    const started = core.transaction(() => workerDispatcher.claimNextRequested(slots).map(job => {
      const attempt = workerDispatcher.startAttempt(job.jobId, { hostId: job.hostId });
      return { job, attemptId: attempt.attemptId };
    }));
    for (const { job, attemptId } of started) {
      const worker = this.runWorker(job, attemptId, epoch, onWorkerJob)
        .catch((error) => {
          logger?.warn("runtime-loop", "Worker completion failed", { jobId: job.jobId, attemptId, error: message(error) });
        })
        .finally(() => this.workers.delete(worker));
      this.workers.add(worker);
    }
    return started.length;
  }

  private async runWorker(
    job: WorkerJob, attemptId: string, epoch: number, run: NonNullable<BotRuntimeLoopOptions["onWorkerJob"]>,
  ): Promise<void> {
    const { workerDispatcher } = this.options;
    let result: WorkerResult;
    try {
      result = await run(job);
    } catch (error) {
      result = { state: "failed", summary: { error: message(error) } };
    }
    this.assertEpoch(epoch);
    if (result.state === "cancelled" && workerDispatcher.getAttempt(attemptId)?.state === "running") {
      workerDispatcher.requestCancel(job.jobId);
    }
    try {
      await workerDispatcher.completeAttempt(job.jobId, attemptId, result);
    } finally {
      // Completion may have committed even if the initial inbox ACK failed.
      this.assertEpoch(epoch);
      await workerDispatcher.flushPendingReports();
    }
  }
}
