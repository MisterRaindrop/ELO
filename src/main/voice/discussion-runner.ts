import { randomUUID } from "node:crypto";
import type { VoiceDiscussion, VoiceMessage, VoiceQueuedMessage, VoiceQueueOutcome } from "../../shared/voice";
import type { VoiceService } from "./voice-service";

export interface RunEntry {
  readonly runId: string;
  readonly discussionId: string;
  readonly kind: "chat" | "queue" | "mobile" | "live";
  readonly controller: AbortController;
}

export interface RunRegistryPort {
  isBusy(discussionId: string): boolean;
  hasActiveLive(discussionId: string): boolean;
  register(entry: RunEntry): boolean;
  unregister(runId: string): void;
  cancelFor(discussionId: string): void;
  activeCount(): number;
}

export class RunRegistry implements RunRegistryPort {
  private readonly byDiscussion = new Map<string, RunEntry>();
  private readonly byRun = new Map<string, RunEntry>();

  isBusy(discussionId: string): boolean {
    return this.byDiscussion.has(discussionId);
  }

  hasActiveLive(discussionId: string): boolean {
    return this.byDiscussion.get(discussionId)?.kind === "live";
  }

  register(entry: RunEntry): boolean {
    if (entry.controller.signal.aborted || this.isBusy(entry.discussionId) || this.byRun.has(entry.runId)) return false;
    this.byDiscussion.set(entry.discussionId, entry);
    this.byRun.set(entry.runId, entry);
    return true;
  }

  unregister(runId: string): void {
    const entry = this.byRun.get(runId);
    if (!entry) return;
    this.byRun.delete(runId);
    this.byDiscussion.delete(entry.discussionId);
  }

  cancelFor(discussionId: string): void {
    // Hold admission until the cancelled run finishes its cleanup.
    this.byDiscussion.get(discussionId)?.controller.abort();
  }

  activeCount(): number {
    return this.byDiscussion.size;
  }
}

export type DiscussionQueueStore = Pick<VoiceService,
  "list" | "claimQueuedMessage" | "finishQueuedMessage" | "retryQueuedResult" | "releaseQueueOwner">;

export interface DiscussionQueueRunnerOptions {
  store: DiscussionQueueStore;
  registry: RunRegistryPort;
  dispatch(
    discussion: VoiceDiscussion,
    message: VoiceQueuedMessage,
    signal: AbortSignal,
  ): Promise<VoiceMessage | undefined>;
}

interface Drain {
  controller: AbortController;
  nudged: boolean;
  done: Promise<void>;
}

interface PendingResult {
  token: string;
  outcome: VoiceQueueOutcome;
}

const QUEUE_OWNER = "main-runner";

/** One runner owns the queue for the lifetime of the main-process VoiceService. */
export class DiscussionQueueRunner {
  private readonly drains = new Map<string, Drain>();
  private readonly pendingResults = new Map<string, PendingResult>();
  private disposed = false;
  private disposal?: Promise<void>;

  constructor(private readonly options: DiscussionQueueRunnerOptions) {}

  nudge(discussionId: string): Promise<void> {
    return this.schedule(discussionId);
  }

  async pumpAll(): Promise<void> {
    if (this.disposed) return;
    const discussions = new Map((await this.options.store.list()).map((item) => [item.id, item]));
    const ids = new Set([...discussions.keys(), ...this.pendingResults.keys()]);
    const results = await Promise.allSettled([...ids].map((id) => this.schedule(id, discussions.get(id))));
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  }

  async cancel(discussionId: string): Promise<void> {
    const drain = this.drains.get(discussionId);
    if (!drain) return;
    drain.controller.abort();
    await drain.done;
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    const drains = [...this.drains.values()];
    this.disposal = (async () => {
      await Promise.allSettled(drains.map((drain) => drain.done));
      await this.options.store.releaseQueueOwner(QUEUE_OWNER);
      this.pendingResults.clear();
    })().catch((error) => {
      this.disposal = undefined;
      throw error;
    });
    for (const drain of drains) drain.controller.abort();
    return this.disposal;
  }

  private schedule(discussionId: string, snapshot?: VoiceDiscussion): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const existing = this.drains.get(discussionId);
    if (existing) {
      existing.nudged = true;
      return existing.done;
    }

    const drain: Drain = {
      controller: new AbortController(),
      nudged: false,
      done: Promise.resolve().then(() => this.run(discussionId, drain, snapshot)),
    };
    this.drains.set(discussionId, drain);
    return drain.done;
  }

  private async run(discussionId: string, drain: Drain, snapshot?: VoiceDiscussion): Promise<void> {
    try {
      while (!drain.controller.signal.aborted) {
        const readLatest = drain.nudged || !snapshot;
        drain.nudged = false;
        const discussion = readLatest
          ? (await this.options.store.list()).find((item) => item.id === discussionId)
          : snapshot;
        snapshot = undefined;
        if (drain.controller.signal.aborted) return;
        if (discussion) await this.drainQueue(discussion, drain.controller);
        else this.pendingResults.delete(discussionId);
        // A wakeup during a list, claim or execution can carry a newer queue snapshot.
        if (!drain.nudged) return;
      }
    } finally {
      this.drains.delete(discussionId);
    }
  }

  private async drainQueue(discussion: VoiceDiscussion, controller: AbortController): Promise<void> {
    const { id } = discussion;
    const { store, registry } = this.options;
    const head = discussion.queue?.[0];
    const pending = this.pendingResults.get(id);
    if (!pending && head?.status !== "queued") return;
    if (head?.origin === "phone" && registry.hasActiveLive(id)) return;
    const runId = randomUUID();
    if (!registry.register({ runId, discussionId: id, kind: "queue", controller })) return;

    try {
      if (pending) discussion = await this.commit(id, pending);
      while (!controller.signal.aborted) {
        const message = discussion.queue?.[0];
        if (message?.status !== "queued") return;
        const claim = await store.claimQueuedMessage(id, message, QUEUE_OWNER);
        discussion = claim.discussion;
        if (!claim.token) {
          // A concurrent edit may have changed the head. An unchanged head was denied.
          if (JSON.stringify(discussion.queue?.[0]) === JSON.stringify(message)) return;
          continue;
        }
        const outcome = await this.dispatchOutcome(discussion, message, controller.signal);
        const result = { token: claim.token, outcome };
        this.pendingResults.set(id, result);
        try {
          discussion = await this.commit(id, result);
        } catch {
          // Retry once here. Keep the result for another wakeup if the write still fails.
          discussion = await this.commit(id, result);
        }
      }
    } finally {
      registry.unregister(runId);
    }
  }

  private async dispatchOutcome(
    discussion: VoiceDiscussion,
    message: VoiceQueuedMessage,
    signal: AbortSignal,
  ): Promise<VoiceQueueOutcome> {
    try {
      signal.throwIfAborted();
      const reply = await this.options.dispatch(discussion, message, signal);
      return reply ? { kind: "completed", reply: structuredClone(reply) } : { kind: "completed" };
    } catch (error) {
      return {
        kind: "failed",
        error: signal.aborted
          ? "已停止执行。请检查结果后再重试。"
          : error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async commit(discussionId: string, result: PendingResult): Promise<VoiceDiscussion> {
    // The same token and outcome also work when the store committed but its response was lost.
    const discussion = await this.options.store.finishQueuedMessage(result.token, QUEUE_OWNER, result.outcome);
    this.pendingResults.delete(discussionId);
    return discussion;
  }
}
