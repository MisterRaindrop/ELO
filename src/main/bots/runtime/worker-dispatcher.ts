import { randomUUID } from "node:crypto";
import { coreHostId } from "../../../shared/execution-contracts";
import type { CoreDatabase } from "../../core/database";
import type { ChannelGateway, InboundTurnEnvelope } from "./channel-gateway";

type Completion = "succeeded" | "failed" | "cancelled";
export type WorkerAttemptState =
  | "starting" | "running" | "cancelling" | "disconnected" | "reconciling" | "unknown" | Completion;
export type WorkerJobState = "requested" | "assigned" | WorkerAttemptState;

export interface WorkerJob {
  jobId: string;
  operationId: string;
  parentTurnId: string;
  parentConversationId: string;
  botId: string;
  itemUid: string | null;
  budgetId: string;
  hostId: string;
  repoCwd: string;
  leaseId: string | null;
  lockedProvider: string | null;
  lockedModel: string | null;
  lockedEffort: string | null;
  prompt: string;
  state: WorkerJobState;
  activeAttemptId: string | null;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export type EnqueueJobInput = Pick<WorkerJob,
  "operationId" | "parentTurnId" | "parentConversationId" | "botId" | "budgetId" | "repoCwd" | "prompt"
> & Partial<Pick<WorkerJob, "itemUid" | "hostId" | "leaseId" | "lockedProvider" | "lockedModel" | "lockedEffort">>;

export interface WorkerAttempt {
  attemptId: string;
  jobId: string;
  attemptNumber: number;
  attemptGeneration: number;
  hostId: string;
  remoteJobHandle: string | null;
  executionId: string | null;
  lastEventSeq: number;
  state: WorkerAttemptState;
  resultSummary: Record<string, unknown> | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface StartAttemptInput {
  hostId: string;
  leaseId?: string;
  executionId?: string;
  remoteJobHandle?: string;
}

export interface ReconcileOutcome {
  state: "running" | "succeeded" | "failed" | "unknown";
  lastEventSeq?: number;
  summary?: Record<string, unknown>;
}

type FinalOutcome = { state: Completion; summary: Record<string, unknown> };
type AttemptRow = Omit<WorkerAttempt, "resultSummary"> & { resultSummary: string | null };
type InboxAck = Awaited<ReturnType<ChannelGateway["ingest"]>>;
interface ReportGateway {
  ingest(envelope: InboundTurnEnvelope): InboxAck | Promise<InboxAck>;
}
const jobColumns = `
  job_id AS jobId, operation_id AS operationId, parent_turn_id AS parentTurnId,
  parent_conversation_id AS parentConversationId, bot_id AS botId, item_uid AS itemUid, budget_id AS budgetId,
  host_id AS hostId, repo_cwd AS repoCwd, lease_id AS leaseId, locked_provider AS lockedProvider,
  locked_model AS lockedModel, locked_effort AS lockedEffort, prompt, state, active_attempt_id AS activeAttemptId,
  version, created_at AS createdAt, updated_at AS updatedAt`;
const attemptColumns = `
  attempt_id AS attemptId, job_id AS jobId, attempt_number AS attemptNumber, attempt_generation AS attemptGeneration,
  host_id AS hostId, remote_job_handle AS remoteJobHandle, execution_id AS executionId, last_event_seq AS lastEventSeq,
  state, result_summary_json AS resultSummary, started_at AS startedAt, finished_at AS finishedAt`;
const pendingPrefix = "worker_report_pending:";

function attemptFromRow(row: AttemptRow): WorkerAttempt {
  return { ...row, resultSummary: row.resultSummary === null ? null : JSON.parse(row.resultSummary) };
}

/** worker_start calls enqueueJob only. The scheduler owns all claims and attempts. */
export class WorkerDispatcher {
  private readonly deliveries = new Map<string, Promise<void>>();

  constructor(
    private readonly core: CoreDatabase,
    private readonly gateway?: ReportGateway,
    private readonly now: () => number = Date.now,
  ) {}

  enqueueJob(input: EnqueueJobInput): { job: WorkerJob; created: boolean } {
    if (!input.operationId.trim()) throw new Error("A worker operation id is required");
    const now = this.now();
    const inserted = this.core.db.prepare(`
      INSERT INTO worker_jobs (job_id, operation_id, parent_turn_id, parent_conversation_id, bot_id, item_uid,
        budget_id, host_id, repo_cwd, lease_id, locked_provider, locked_model, locked_effort, prompt,
        state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'requested', ?, ?)
      ON CONFLICT(operation_id) DO NOTHING RETURNING ${jobColumns}
    `).get(randomUUID(), input.operationId, input.parentTurnId, input.parentConversationId, input.botId,
      input.itemUid ?? null, input.budgetId, input.hostId ?? coreHostId, input.repoCwd, input.leaseId ?? null,
      input.lockedProvider ?? null, input.lockedModel ?? null, input.lockedEffort ?? null, input.prompt, now, now);
    const job = (inserted ?? this.core.db.prepare(`SELECT ${jobColumns} FROM worker_jobs WHERE operation_id = ?`)
      .get(input.operationId)) as unknown as WorkerJob;
    if (job.botId !== input.botId || job.parentConversationId !== input.parentConversationId
      || job.parentTurnId !== input.parentTurnId) throw new Error("Worker operation belongs to another parent");
    return { job, created: !!inserted };
  }

  getJob(jobId: string): WorkerJob | undefined {
    return this.core.db.prepare(`SELECT ${jobColumns} FROM worker_jobs WHERE job_id = ?`)
      .get(jobId) as unknown as WorkerJob | undefined;
  }

  getAttempt(attemptId: string): WorkerAttempt | undefined {
    const row = this.core.db.prepare(`SELECT ${attemptColumns} FROM worker_attempts WHERE attempt_id = ?`).get(attemptId);
    return row && attemptFromRow(row as AttemptRow);
  }

  claimNextRequested(limit = 1): WorkerJob[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Invalid worker claim limit");
    return this.core.transaction(() => {
      const jobs = this.core.db.prepare(`SELECT ${jobColumns} FROM worker_jobs
        WHERE state = 'requested' ORDER BY created_at, rowid LIMIT ?`).all(limit) as unknown as WorkerJob[];
      return jobs.map((job) => this.advance(job, "assigned", this.now()));
    });
  }

  /** Persist starting before preflight or submission when the acknowledgement can arrive later. */
  beginAttempt(jobId: string, input: StartAttemptInput): WorkerAttempt {
    return this.core.transaction(() => this.createAttempt(this.requireJob(jobId), randomUUID(), input, "starting"));
  }

  markAttemptRunning(jobId: string, attemptId: string): WorkerAttempt {
    return this.transition(jobId, attemptId, ["starting"], "running");
  }

  /** Local fast path. A crash between the two commits leaves a reconcilable starting attempt. */
  startAttempt(jobId: string, input: StartAttemptInput): WorkerAttempt {
    const attempt = this.beginAttempt(jobId, input);
    return this.markAttemptRunning(jobId, attempt.attemptId);
  }

  markAttemptStartFailed(jobId: string, attemptId: string, error: unknown): Promise<WorkerAttempt> {
    return this.finish(jobId, attemptId, "starting", {
      state: "failed", summary: { error: error instanceof Error ? error.message : String(error) },
    });
  }

  markDisconnected(jobId: string, attemptId: string): WorkerAttempt {
    return this.core.transaction(() => {
      const job = this.requireJob(jobId);
      // The executor may lose contact before the local starting record exists.
      // Bind that same submission id so recovery never launches a second writer.
      if (job.state === "assigned") return this.createAttempt(job, attemptId, { hostId: job.hostId }, "disconnected");
      return this.move(job, attemptId, ["starting", "running", "cancelling"], "disconnected");
    });
  }

  beginReconciling(jobId: string, attemptId: string): WorkerAttempt {
    return this.transition(jobId, attemptId, ["disconnected"], "reconciling");
  }

  async reconcileAttempt(jobId: string, attemptId: string, outcome: ReconcileOutcome): Promise<WorkerAttempt> {
    const { state, lastEventSeq, summary } = outcome;
    if (lastEventSeq !== undefined && (!Number.isSafeInteger(lastEventSeq) || lastEventSeq < 0)) {
      throw new RangeError("Invalid worker event sequence");
    }
    if (state === "succeeded" || state === "failed") {
      return this.finish(jobId, attemptId, "reconciling", { state, summary: summary ?? {} }, lastEventSeq);
    }
    // Unknown exit is not proof of completion. Keep the attempt fenced and do not publish :done.
    if (state !== "running" && state !== "unknown") throw new Error("Invalid worker reconciliation outcome");
    return this.transition(jobId, attemptId, ["reconciling"], state, summary, lastEventSeq);
  }

  requestCancel(jobId: string): WorkerAttempt {
    return this.core.transaction(() => {
      const job = this.requireJob(jobId);
      if (!job.activeAttemptId) throw new Error("No active worker attempt");
      return this.move(job, job.activeAttemptId, ["running"], "cancelling");
    });
  }

  completeAttempt(jobId: string, attemptId: string, outcome: FinalOutcome): Promise<WorkerAttempt> {
    if (!["succeeded", "failed", "cancelled"].includes(outcome.state)) throw new Error("Invalid worker completion");
    return this.finish(jobId, attemptId, outcome.state === "cancelled" ? "cancelling" : "running", outcome);
  }

  private requireJob(jobId: string): WorkerJob {
    const job = this.getJob(jobId);
    if (!job) throw new Error("Unknown worker job");
    return job;
  }

  private advance(job: WorkerJob, state: WorkerJobState, now: number, attemptId = job.activeAttemptId,
    hostId = job.hostId, leaseId = job.leaseId): WorkerJob {
    const row = this.core.db.prepare(`
      UPDATE worker_jobs SET state = ?, active_attempt_id = ?, host_id = ?, lease_id = ?, version = version + 1, updated_at = ?
      WHERE job_id = ? AND version = ? AND state = ? AND active_attempt_id IS ? RETURNING ${jobColumns}
    `).get(state, attemptId, hostId, leaseId, now, job.jobId, job.version, job.state, job.activeAttemptId);
    if (!row) throw new Error("Stale worker job transition");
    return row as unknown as WorkerJob;
  }

  private createAttempt(job: WorkerJob, attemptId: string, input: StartAttemptInput,
    state: "starting" | "disconnected"): WorkerAttempt {
    if (job.state !== "assigned" || job.activeAttemptId !== null || !attemptId.trim() || !input.hostId.trim()) {
      throw new Error("Expected an assigned worker job without an active attempt");
    }
    const now = this.now();
    const row = this.core.db.prepare(`
      INSERT INTO worker_attempts (attempt_id, job_id, attempt_number, attempt_generation, host_id,
        remote_job_handle, execution_id, state, started_at)
      SELECT ?, ?, COALESCE(MAX(attempt_number), 0) + 1, COALESCE(MAX(attempt_generation), 0) + 1, ?, ?, ?, ?, ?
      FROM worker_attempts WHERE job_id = ? RETURNING ${attemptColumns}
    `).get(attemptId, job.jobId, input.hostId, input.remoteJobHandle ?? null,
      input.executionId ?? null, state, now, job.jobId);
    this.advance(job, state, now, attemptId, input.hostId, input.leaseId ?? job.leaseId);
    return attemptFromRow(row as AttemptRow);
  }

  private transition(jobId: string, attemptId: string, from: WorkerAttemptState[], state: WorkerAttemptState,
    summary?: Record<string, unknown>, seq?: number): WorkerAttempt {
    return this.core.transaction(() => this.move(this.requireJob(jobId), attemptId, from, state, summary, seq));
  }

  private move(job: WorkerJob, attemptId: string, from: WorkerAttemptState[], state: WorkerAttemptState,
    summary?: Record<string, unknown>, seq?: number): WorkerAttempt {
    if (job.activeAttemptId !== attemptId || !from.some((source) => source === job.state)) {
      throw new Error(`Stale worker attempt or invalid transition from ${job.state} to ${state}`);
    }
    const now = this.now();
    const done = state === "succeeded" || state === "failed" || state === "cancelled";
    const row = this.core.db.prepare(`
      UPDATE worker_attempts SET state = ?, last_event_seq = COALESCE(?, last_event_seq),
        result_summary_json = COALESCE(?, result_summary_json), finished_at = ?
      WHERE job_id = ? AND attempt_id = ? AND state = ? AND (? IS NULL OR last_event_seq <= ?)
      RETURNING ${attemptColumns}
    `).get(state, seq ?? null, summary === undefined ? null : JSON.stringify(summary), done ? now : null,
      job.jobId, attemptId, job.state, seq ?? null, seq ?? null);
    if (!row) throw new Error("Stale worker attempt or event sequence");
    this.advance(job, state, now);
    return attemptFromRow(row as AttemptRow);
  }

  private async finish(jobId: string, attemptId: string, from: WorkerAttemptState,
    outcome: FinalOutcome, seq?: number): Promise<WorkerAttempt> {
    const attempt = this.core.transaction(() => {
      const job = this.requireJob(jobId);
      if (job.activeAttemptId === attemptId && job.state === outcome.state) {
        return this.getAttempt(attemptId)!; // A repeated callback cannot replace the original result.
      }
      const result = this.move(job, attemptId, [from], outcome.state, outcome.summary, seq);
      // Gateway.ingest requires its own commit. This pointer closes the crash window
      // between the terminal transaction and the durable inbox ACK.
      if (this.gateway) this.core.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)")
        .run(pendingPrefix + attemptId, attemptId);
      return result;
    });
    if (this.gateway) await this.scheduleReport(attempt);
    return attempt;
  }

  /** Run at dispatcher recovery, including after an interrupted or failed inbox ACK. */
  async flushPendingReports(): Promise<void> {
    if (!this.gateway) return;
    const rows = this.core.db.prepare("SELECT value FROM meta WHERE key GLOB ? ORDER BY rowid").all(pendingPrefix + "*");
    for (const row of rows) {
      const attempt = this.getAttempt(row.value as string);
      if (attempt) await this.scheduleReport(attempt);
      else this.core.db.prepare("DELETE FROM meta WHERE key = ?").run(pendingPrefix + row.value);
    }
  }

  private scheduleReport(attempt: WorkerAttempt): Promise<void> {
    const existing = this.deliveries.get(attempt.attemptId);
    if (existing) return existing;
    const delivery = Promise.resolve().then(() => this.deliverReport(attempt))
      .finally(() => this.deliveries.delete(attempt.attemptId));
    this.deliveries.set(attempt.attemptId, delivery);
    return delivery;
  }

  private async deliverReport(attempt: WorkerAttempt): Promise<void> {
    const { jobId, attemptId, state, resultSummary } = attempt;
    const key = pendingPrefix + attemptId;
    if (!this.gateway || !this.core.db.prepare("SELECT 1 FROM meta WHERE key = ?").get(key)) return;
    const { botId, parentConversationId, parentTurnId, budgetId, itemUid } = this.requireJob(jobId);
    const closed = itemUid && this.core.db.prepare(`SELECT 1 FROM bot_items
      WHERE uid = ? AND (closed_at IS NOT NULL OR status IN ('done', 'canceled'))`).get(itemUid);
    if (!closed) {
      const envelope: InboundTurnEnvelope = {
        source: "worker_report", dedupeKey: `worker:${attemptId}:done`, externalKey: parentConversationId,
        actor: { kind: "automation", id: `worker:${jobId}` },
        payload: { botId, conversationId: parentConversationId, parentConversationId, parentTurnId, budgetId, itemUid, jobId, attemptId,
          state, summary: resultSummary, unattended: true },
      };
      const ack = await this.gateway.ingest(envelope);
      if (!ack.accepted && !ack.duplicate) throw new Error("Worker report was not accepted");
    }
    this.core.db.prepare("DELETE FROM meta WHERE key = ?").run(key);
  }
}
