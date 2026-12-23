import { randomUUID } from "node:crypto";
import type { CoreDatabase } from "../../core/database";
import type { ReconcileOutcome, WorkerAttempt, WorkerDispatcher, WorkerJob } from "./worker-dispatcher";

export const WORKER_JOB_PROTOCOL = "worker.job.v1";

export type RemoteSubmitRequest = Pick<WorkerJob,
  "operationId" | "jobId" | "repoCwd" | "prompt" | "lockedProvider" | "lockedModel" | "lockedEffort"
> & Pick<WorkerAttempt, "attemptId" | "attemptGeneration">;

export interface RemoteHandle {
  remoteJobHandle: string;
}

export interface RemoteSubmitResponse extends RemoteHandle {
  accepted: true;
  deduplicated: boolean;
}

export interface RemoteWorkerResult {
  state: "succeeded" | "failed" | "cancelled";
  summary: Record<string, unknown>;
}

export interface RemoteApproval {
  approvalId: string;
  summary: string;
}

export interface RemoteWorkerStatus {
  state: "starting" | "running" | "waiting_approval" | "unknown" | RemoteWorkerResult["state"];
  attemptGeneration: number;
  lastEventSeq: number;
  pendingApproval?: RemoteApproval;
  summary?: Record<string, unknown>;
}

export interface RemoteWorkerEvent {
  seq: number;
  attemptGeneration: number;
  type: string;
  payload: Record<string, unknown>;
}

export interface ReadEventsRequest extends RemoteHandle {
  afterSeq: number;
  limit?: number;
}

export interface ReadEventsResponse {
  events: RemoteWorkerEvent[];
  /** Sequence of the last event returned, or afterSeq for an empty page. */
  nextSeq: number;
}

export interface AckEventsRequest extends RemoteHandle {
  attemptGeneration: number;
  upToSeq: number;
}

export interface CancelRequest extends RemoteHandle {
  expectedGeneration: number;
  reason?: string;
}

export interface CancelResponse {
  cancelled: boolean;
  state: string;
  staleGeneration?: boolean;
}

export interface RemoteWorkerTransport {
  submit(request: RemoteSubmitRequest): Promise<RemoteSubmitResponse>;
  getStatus(request: RemoteHandle): Promise<RemoteWorkerStatus>;
  readEvents(request: ReadEventsRequest): Promise<ReadEventsResponse>;
  ackEvents(request: AckEventsRequest): Promise<{ ackedSeq: number }>;
  cancel(request: CancelRequest): Promise<CancelResponse>;
  getResult(request: RemoteHandle): Promise<RemoteWorkerResult | undefined>;
}

export type RemoteReconcileResult =
  | { status: "approval_paused"; pendingApproval?: RemoteApproval }
  | { status: ReconcileOutcome["state"] | "cancelled"; attempt: WorkerAttempt };

function terminal(state: string): state is RemoteWorkerResult["state"] {
  return state === "succeeded" || state === "failed" || state === "cancelled";
}

export class RemoteWorkerCoordinator {
  constructor(
    private readonly core: CoreDatabase,
    private readonly dispatcher: WorkerDispatcher,
    private readonly transport: RemoteWorkerTransport,
  ) {}

  async dispatchAttempt(jobId: string, hostId: string, leaseId?: string): Promise<WorkerAttempt> {
    const job = this.dispatcher.getJob(jobId);
    if (!job) throw new Error("Unknown worker job");
    const { operationId, repoCwd, prompt, lockedProvider, lockedModel, lockedEffort } = job;
    const { attemptId, attemptGeneration } = this.dispatcher.startAttempt(jobId, { hostId, leaseId });
    try {
      const { remoteJobHandle } = await this.transport.submit({
        operationId, jobId, attemptId, attemptGeneration, repoCwd, prompt, lockedProvider, lockedModel, lockedEffort,
      });
      if (!remoteJobHandle.trim()) throw new Error("Missing remote worker handle");
      // The handle is assigned by the server. A late ACK may bind a disconnected attempt, never a replacement.
      const bound = this.core.db.prepare(`
        UPDATE worker_attempts SET remote_job_handle = ?
        WHERE attempt_id = ? AND attempt_generation = ? AND remote_job_handle IS NULL
          AND state IN ('running', 'disconnected')
          AND job_id = (SELECT job_id FROM worker_jobs WHERE active_attempt_id = ? AND job_id = ?)
      `).run(remoteJobHandle, attemptId, attemptGeneration, attemptId, jobId);
      if (!bound.changes) throw new Error("Stale remote worker submission");
      return this.activeAttempt(attemptId);
    } catch (error) {
      // A lost submit response does not establish whether the worker started.
      if (this.dispatcher.getAttempt(attemptId)?.state === "running") this.handleDisconnect(attemptId);
      throw error;
    }
  }

  handleDisconnect(attemptId: string): WorkerAttempt {
    const attempt = this.activeAttempt(attemptId);
    if (attempt.state === "disconnected" || attempt.state === "reconciling"
      || attempt.state === "unknown" || terminal(attempt.state)) return attempt;
    return this.dispatcher.markDisconnected(attempt.jobId, attemptId);
  }

  async reconcileOnReconnect(attemptId: string): Promise<RemoteReconcileResult> {
    const attempt = this.activeAttempt(attemptId);
    const { remoteJobHandle, attemptGeneration, state } = attempt;
    if (terminal(state) || state === "unknown") return { status: state, attempt };
    if (!remoteJobHandle) return this.reconcile(attempt, { state: "unknown" });

    const status = await this.transport.getStatus({ remoteJobHandle });
    // A lost handle has no log to read. A known handle can still carry events from before an unknown exit.
    if (status.state === "unknown" && (status.attemptGeneration !== attemptGeneration
      || status.lastEventSeq < attempt.lastEventSeq)) {
      return this.reconcile(attempt, { state: "unknown" });
    }
    if (status.attemptGeneration !== attemptGeneration) throw new Error("Stale remote worker generation");
    const lastEventSeq = await this.syncEvents(attempt, remoteJobHandle, status.lastEventSeq);
    if (status.state === "waiting_approval") {
      // No local approval state in v44. Keep the attempt fenced and poll the same handle after a decision.
      return { status: "approval_paused", pendingApproval: status.pendingApproval };
    }
    if (!terminal(status.state)) {
      return this.reconcile(attempt, { state: status.state === "unknown" ? "unknown" : "running", lastEventSeq });
    }
    const result = await this.transport.getResult({ remoteJobHandle });
    if (!result || result.state !== status.state) throw new Error("Unconfirmed remote worker result");
    if (result.state !== "cancelled") {
      return this.reconcile(attempt, { state: result.state, summary: result.summary, lastEventSeq });
    }

    // The dispatcher only accepts cancellation via running -> cancelling -> cancelled.
    if (state === "disconnected" || state === "reconciling") {
      await this.reconcile(attempt, { state: "running", lastEventSeq });
    }
    if (state !== "cancelling") this.dispatcher.requestCancel(attempt.jobId);
    const cancelled = await this.dispatcher.completeAttempt(attempt.jobId, attemptId, result);
    return { status: "cancelled", attempt: cancelled };
  }

  async cancelAttempt(attemptId: string, expectedGeneration: number, reason?: string): Promise<CancelResponse> {
    const { remoteJobHandle, attemptGeneration, state } = this.activeAttempt(attemptId);
    if (attemptGeneration !== expectedGeneration) return { cancelled: false, state, staleGeneration: true };
    if (!remoteJobHandle || state === "unknown" || terminal(state)) return { cancelled: false, state };
    const response = await this.transport.cancel({ remoteJobHandle, expectedGeneration, reason });
    if (!response.staleGeneration && terminal(response.state)) await this.reconcileOnReconnect(attemptId);
    return response;
  }

  private activeAttempt(attemptId: string): WorkerAttempt {
    const attempt = this.dispatcher.getAttempt(attemptId);
    if (!attempt || this.dispatcher.getJob(attempt.jobId)?.activeAttemptId !== attemptId) {
      throw new Error("Unknown or stale remote worker attempt");
    }
    return attempt;
  }

  private async reconcile(attempt: WorkerAttempt, outcome: ReconcileOutcome): Promise<RemoteReconcileResult> {
    const { jobId, attemptId, state } = attempt;
    if (state !== "reconciling") {
      if (state !== "disconnected") this.dispatcher.markDisconnected(jobId, attemptId);
      this.dispatcher.beginReconciling(jobId, attemptId);
    }
    const updated = await this.dispatcher.reconcileAttempt(jobId, attemptId, outcome);
    return { status: outcome.state, attempt: updated };
  }

  private async syncEvents(attempt: WorkerAttempt, remoteJobHandle: string, target: number): Promise<number> {
    const { attemptGeneration } = attempt;
    let afterSeq = attempt.lastEventSeq;
    if (!Number.isSafeInteger(target) || target < afterSeq) throw new Error("Invalid remote event sequence");
    do {
      const limit = Math.max(1, Math.min(100, target - afterSeq));
      const { events, nextSeq } = await this.transport.readEvents({ remoteJobHandle, afterSeq, limit });
      if (events.length > limit || nextSeq !== afterSeq + events.length || (nextSeq === afterSeq && nextSeq < target)
        || events.some((event, i) => event.seq !== afterSeq + i + 1 || event.attemptGeneration !== attemptGeneration)) {
        throw new Error("Invalid remote event page");
      }
      if (events.length) this.recordEvents(attempt, afterSeq, events);
      afterSeq = nextSeq;
    } while (afterSeq < target);
    const { ackedSeq } = await this.transport.ackEvents({ remoteJobHandle, attemptGeneration, upToSeq: afterSeq });
    if (!Number.isSafeInteger(ackedSeq) || ackedSeq < afterSeq) throw new Error("Incomplete remote event ACK");
    return afterSeq;
  }

  private recordEvents(attempt: WorkerAttempt, afterSeq: number, events: RemoteWorkerEvent[]): void {
    const { attemptId, attemptGeneration, jobId } = attempt;
    this.core.transaction(() => {
      const updated = this.core.db.prepare(`
        UPDATE worker_attempts SET last_event_seq = ?
        WHERE attempt_id = ? AND attempt_generation = ? AND last_event_seq = ? AND state = ?
          AND job_id = (SELECT job_id FROM worker_jobs WHERE active_attempt_id = ? AND job_id = ?)
      `).run(events.at(-1)!.seq, attemptId, attemptGeneration, afterSeq, attempt.state, attemptId, jobId);
      if (!updated.changes) throw new Error("Stale remote worker event cursor");
      // Persist receipts with the cursor before ACK. Only the dispatcher's :done report starts a parent turn.
      const receipt = this.core.db.prepare(`
        INSERT INTO channel_inbox (id, dedupe_key, source, external_key, actor_json, payload_json, state, received_at, updated_at)
        VALUES (?, ?, 'worker_event', ?, ?, ?, 'completed', ?, ?) ON CONFLICT(dedupe_key) DO NOTHING
      `);
      const actor = JSON.stringify({ kind: "automation", id: `worker:${jobId}` });
      const now = Date.now();
      for (const event of events) {
        receipt.run(randomUUID(), `worker:${attemptId}:${event.seq}`, attemptId, actor, JSON.stringify(event), now, now);
      }
    });
  }
}

interface SimulatedJob extends Omit<RemoteWorkerStatus, "lastEventSeq"> {
  events: RemoteWorkerEvent[];
  ackedSeq: number;
}

/** A process-free executor. Only explicit simulation actions can advance a paused job. */
export class InMemoryRemoteWorkerServer implements RemoteWorkerTransport {
  private readonly operations = new Map<string, string>();
  private readonly jobs = new Map<string, SimulatedJob>();

  async submit({ operationId, attemptGeneration }: RemoteSubmitRequest): Promise<RemoteSubmitResponse> {
    const existing = this.operations.get(operationId);
    if (existing) return { remoteJobHandle: existing, accepted: true, deduplicated: true };
    if (!operationId.trim() || !Number.isSafeInteger(attemptGeneration) || attemptGeneration < 1) {
      throw new Error("Invalid remote worker submission");
    }
    const remoteJobHandle = randomUUID();
    const job: SimulatedJob = { state: "running", attemptGeneration, events: [], ackedSeq: 0 };
    this.operations.set(operationId, remoteJobHandle);
    this.jobs.set(remoteJobHandle, job);
    this.emit(job, "running");
    return { remoteJobHandle, accepted: true, deduplicated: false };
  }

  async getStatus({ remoteJobHandle }: RemoteHandle): Promise<RemoteWorkerStatus> {
    const job = this.jobs.get(remoteJobHandle);
    if (!job) return { state: "unknown", attemptGeneration: 0, lastEventSeq: 0 };
    const { state, attemptGeneration, events, pendingApproval, summary } = job;
    return structuredClone({ state, attemptGeneration, lastEventSeq: events.length, pendingApproval, summary });
  }

  async readEvents({ remoteJobHandle, afterSeq, limit = 100 }: ReadEventsRequest): Promise<ReadEventsResponse> {
    const { events } = this.requireJob(remoteJobHandle);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError("Invalid remote event cursor or limit");
    }
    const page = events.slice(afterSeq, afterSeq + limit);
    return { events: structuredClone(page), nextSeq: afterSeq + page.length };
  }

  async ackEvents({ remoteJobHandle, attemptGeneration, upToSeq }: AckEventsRequest): Promise<{ ackedSeq: number }> {
    const job = this.requireJob(remoteJobHandle);
    if (job.attemptGeneration !== attemptGeneration) throw new Error("Stale remote worker generation");
    if (!Number.isSafeInteger(upToSeq) || upToSeq < 0 || upToSeq > job.events.length) {
      throw new RangeError("Invalid remote event ACK");
    }
    job.ackedSeq = Math.max(job.ackedSeq, upToSeq);
    return { ackedSeq: job.ackedSeq };
  }

  async cancel({ remoteJobHandle, expectedGeneration, reason }: CancelRequest): Promise<CancelResponse> {
    const job = this.jobs.get(remoteJobHandle);
    if (!job) return { cancelled: false, state: "unknown" };
    if (job.attemptGeneration !== expectedGeneration) {
      return { cancelled: false, state: job.state, staleGeneration: true };
    }
    if (terminal(job.state) || job.state === "unknown") return { cancelled: false, state: job.state };
    this.finish(job, "cancelled", reason === undefined ? {} : { reason });
    return { cancelled: true, state: "cancelled" };
  }

  async getResult({ remoteJobHandle }: RemoteHandle): Promise<RemoteWorkerResult | undefined> {
    const job = this.jobs.get(remoteJobHandle);
    if (!job || !terminal(job.state)) return undefined;
    return { state: job.state, summary: structuredClone(job.summary ?? {}) };
  }

  appendEvent(handle: string, type: string, payload: Record<string, unknown> = {}): void {
    this.emit(this.running(handle), type, payload);
  }

  /** The executor lost the exit status but retained the operation and its event log. */
  markUnknown(handle: string): void {
    this.running(handle).state = "unknown";
  }

  pauseForApproval(handle: string, approval: RemoteApproval): void {
    const job = this.running(handle);
    job.state = "waiting_approval";
    job.pendingApproval = { ...approval };
    this.emit(job, job.state, { ...approval });
  }

  resolveApproval(handle: string, approvalId: string, approved: boolean): void {
    const job = this.requireJob(handle);
    if (job.state !== "waiting_approval" || job.pendingApproval?.approvalId !== approvalId) {
      throw new Error("No matching remote worker approval");
    }
    if (!approved) {
      this.finish(job, "failed", { approvalId, reason: "approval_denied" });
      return;
    }
    delete job.pendingApproval;
    job.state = "running";
    this.emit(job, job.state, { approvalId });
  }

  complete(handle: string, state: "succeeded" | "failed", summary: Record<string, unknown>): void {
    this.finish(this.running(handle), state, summary);
  }

  private requireJob(handle: string): SimulatedJob {
    const job = this.jobs.get(handle);
    if (!job) throw new Error("Unknown remote worker handle");
    return job;
  }

  private running(handle: string): SimulatedJob {
    const job = this.requireJob(handle);
    if (job.state !== "running") throw new Error("Remote worker is not running");
    return job;
  }

  private finish(job: SimulatedJob, state: RemoteWorkerResult["state"], summary: Record<string, unknown>): void {
    delete job.pendingApproval;
    job.state = state;
    job.summary = structuredClone(summary);
    this.emit(job, state, summary);
  }

  private emit(job: SimulatedJob, type: string, payload: Record<string, unknown> = {}): void {
    job.events.push({
      seq: job.events.length + 1, attemptGeneration: job.attemptGeneration, type, payload: structuredClone(payload),
    });
  }
}
