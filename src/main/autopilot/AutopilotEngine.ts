import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type {
  AutopilotApprovalRecord,
  AutopilotChangedEvent,
  AutopilotFinding,
  AutopilotProject,
  AutopilotRun,
  AutopilotSettings,
  AutopilotTimelineEvent,
  CreateRunInput,
  DecisionGateRecord,
  DesignModeCapture,
  ForgeInstanceConfig,
  InlineReviewComment,
  RunCrossReviewRecord,
  RunDiffSnapshot,
  RunVerificationRecord,
  RunWorktreeInfo,
  ShipRunInput,
  ShipRunResult,
  SubWorkerRecord,
} from "../../shared/autopilot-contracts";
import { terminalAutopilotStates } from "../../shared/autopilot-contracts";
import type { NativeAgentQuestion } from "../../shared/bot-contracts";
import type { HostRecord, Language } from "../../shared/contracts";
import type { AgentBackendId, ApprovalRisk } from "../../shared/execution-contracts";
import {
  AgentUsageLimitError,
  type AgentApprovalAnswer,
  type AgentApprovalRequest,
  type AgentAvailability,
  type AgentBackend,
  type AgentBackendRegistry,
  type AgentEvent,
  type AgentLocation,
  type AgentRunInput,
} from "../agents/agent-backend";
import { pathsOutside } from "../executions/risk";
import { formatCaptureForPrompt } from "./AutopilotBrowserHost";
import { holdWorktree, isWorktreeDeleting, WORKTREE_DELETING } from "../worktrees/worktree-guard";
import { localized, type AutopilotLanguageOptions } from "./language";
import { autopilotClassifyRisk, autopilotReadOnlyCommandVerdict, autopilotReadOnlyNote } from "./read-only-policy";
import type {
  CrossModelReviewRequest,
  RunVerificationSuiteOptions,
} from "./VerificationRunner";
import type { ManagedRunWorktree, WorktreeRollbackResult } from "./WorktreeRuntime";

export const RATE_LIMIT_SAFETY_MARGIN_MS = 60_000;
export const RATE_LIMIT_BACKOFF_MINUTES = [30, 60, 120, 240] as const;

const MAX_SET_TIMEOUT_MS = 2_147_483_647;
const MAX_VERIFY_FEEDBACK_CHARS = 12_000;
const DIRECT_LOCK_RETRY_MS = 1_000;
const PROD_DEPLOY_HARD_FLOOR_PATTERNS: readonly RegExp[] = [
  /\b(?:deploy|release)\b[^|;&]*\b(?:prod|production)\b/iu,
  /\b(?:prod|production)\b[^|;&]*\b(?:deploy|release)\b/iu,
];
const ACTIVE_EXECUTING_STATES: ReadonlySet<AutopilotRun["state"]> = new Set([
  "queued",
  "preparing",
  "running",
  "verifying",
  "cross_reviewing",
  "waiting_approval",
  "waiting_decision",
]);

interface AutopilotAgentRunExtras {
  extraEnv?: Record<string, string>;
  readOnlyPolicy?: "autopilot";
  allowedReadOnlyDomains?: readonly string[];
  sshExtraArgs?: string[];
}

/** Port for durable Autopilot SQLite storage. */
export interface AutopilotStorePort {
  getSettings(): AutopilotSettings;
  getProject(projectId: string): AutopilotProject | undefined;
  listQueuedRunIds(limit: number, blocked: readonly string[], probing: readonly string[]): string[];
  listRecoverableRuns(): Pick<AutopilotRun, "id" | "projectId" | "state" | "rateLimitResetsAt">[];
  listDirectLockCandidates(): AutopilotRun[];
  getRun(runId: string): AutopilotRun | undefined;
  createRun(run: AutopilotRun): AutopilotRun;
  updateRun(runId: string, patch: Partial<AutopilotRun>): AutopilotRun;
  appendEvent(event: AutopilotTimelineEvent): void;
  listEvents(runId: string): AutopilotTimelineEvent[];
  listFindings(runId: string): AutopilotFinding[];
  addFinding(finding: AutopilotFinding): AutopilotFinding;
  createDecision(decision: DecisionGateRecord): DecisionGateRecord;
  getDecision(decisionId: string): DecisionGateRecord | undefined;
  updateDecision(decisionId: string, patch: Partial<DecisionGateRecord>): DecisionGateRecord;
  listDecisions(runId?: string): DecisionGateRecord[];
  createApproval(approval: AutopilotApprovalRecord): AutopilotApprovalRecord;
  getApproval(approvalId: string): AutopilotApprovalRecord | undefined;
  updateApproval(approvalId: string, patch: Partial<AutopilotApprovalRecord>): AutopilotApprovalRecord;
  listApprovals(runId?: string): AutopilotApprovalRecord[];
  listComments(runId: string): InlineReviewComment[];
  updateComment(commentId: string, patch: Partial<InlineReviewComment>): InlineReviewComment;
  createSubWorker(worker: SubWorkerRecord): SubWorkerRecord;
  getSubWorker(workerId: string): SubWorkerRecord | undefined;
  updateSubWorker(workerId: string, patch: Partial<SubWorkerRecord>): SubWorkerRecord;
  listSubWorkers(parentRunId: string): SubWorkerRecord[];
  getForge?(forgeId: string): ForgeInstanceConfig | undefined;
}

/** Port for local & remote worktree isolation, direct-lock coordination, and Git ship ops. */
export interface AutopilotWorktreePort {
  prepare(
    project: AutopilotProject,
    runId: string,
    readOnly: boolean,
    checkpoint?: (worktree: ManagedRunWorktree) => void,
  ): Promise<ManagedRunWorktree>;
  rollback(project: AutopilotProject, worktree: ManagedRunWorktree): Promise<WorktreeRollbackResult>;
  acquireLock?(projectId: string, runId: string): void | Promise<void>;
  releaseLock?(projectId: string, runId: string): void | Promise<void>;
  cleanup(project: AutopilotProject, worktree: RunWorktreeInfo): Promise<void>;
  hasChanges(project: AutopilotProject, worktree: RunWorktreeInfo): Promise<boolean>;
  hasUncommittedChanges?(project: AutopilotProject, worktree: RunWorktreeInfo): Promise<boolean>;
  commitAll(
    project: AutopilotProject,
    worktree: RunWorktreeInfo,
    message: string,
  ): Promise<{ commitSha: string }>;
  pushBranch(project: AutopilotProject, worktree: RunWorktreeInfo): Promise<{ branch: string }>;
  mergeToBase(
    project: AutopilotProject,
    worktree: RunWorktreeInfo,
    targetBranch?: string,
  ): Promise<{ commitSha?: string; targetBranch: string }>;
  getDiff?(project: AutopilotProject, worktree: RunWorktreeInfo, runId: string): Promise<RunDiffSnapshot>;
}

/** Port for independent command verification and cross-model read-only review. */
export interface AutopilotVerifierPort {
  runSuite(
    location: AgentLocation,
    cwd: string,
    commands: readonly string[],
    opts?: RunVerificationSuiteOptions,
  ): Promise<RunVerificationRecord>;
  runCrossReview(request: CrossModelReviewRequest): Promise<RunCrossReviewRecord | undefined>;
}

/** Port for creating GitHub PRs or GitLab MRs. */
export interface AutopilotForgePort {
  createPullRequest(input: {
    project: AutopilotProject;
    forge?: ForgeInstanceConfig;
    sourceBranch: string;
    targetBranch: string;
    title: string;
    body: string;
    cwd: string;
  }): Promise<{ url: string; number?: number }>;
}

export interface AutopilotControlGrant {
  runId: string;
  token: string;
  apiUrl: string;
  depth: number;
  cliPath?: string;
  skillPath?: string;
  extraEnv?: Record<string, string>;
  sshExtraArgs?: readonly string[];
  revoke?: () => void;
}

/** Port for issuing per-run bearer grants for the `moshi` CLI control server. */
export interface AutopilotControlPort {
  issueGrant(
    runId: string,
    depth: number,
    options?: { readOnly?: boolean; workerId?: string; location?: AgentLocation },
  ): AutopilotControlGrant | Promise<AutopilotControlGrant>;
  revokeGrant?(runId: string): void;
  revokeWorker?(workerId: string): void;
}

/** Port for coordinating Embedded Browser & Design Mode captures. */
export interface AutopilotBrowserPort {
  getUrl(runId: string): string | undefined;
  getCaptures(runId: string): DesignModeCapture[];
  recordCapture(runId: string, capture: DesignModeCapture): void;
  formatCaptureForPrompt(capture: DesignModeCapture, userNote?: string): string;
  clearRun?(runId: string): void;
}

/** Port for resolving SSH HostRecord entries by ID. */
export interface AutopilotHostPort {
  get(hostId: string): HostRecord | undefined;
  checkCodex?(host: HostRecord, cwd: string, signal: AbortSignal): Promise<AgentAvailability>;
}

export interface AutopilotNotificationEvent {
  kind: "inbox_ready" | "waiting_approval" | "waiting_decision" | "failed" | "rate_limited";
  runId: string;
  title: string;
  body: string;
}

/** Optional port for Desktop + Mobile notifications and renderer state change pushes. */
export interface AutopilotNotifierPort {
  notify(event: AutopilotNotificationEvent): void;
  onChanged?(event: AutopilotChangedEvent): void;
}

/** Optional port for marking linked Kanban tasks completed on ship. */
export interface AutopilotTaskPort {
  completeTask(taskId: string): void | Promise<void>;
}

export interface AutopilotEngineDeps extends AutopilotLanguageOptions {
  store: AutopilotStorePort;
  backends: AgentBackendRegistry;
  worktrees: AutopilotWorktreePort;
  verifier: AutopilotVerifierPort;
  forge?: AutopilotForgePort;
  control: AutopilotControlPort;
  browser?: AutopilotBrowserPort;
  hosts?: AutopilotHostPort;
  notifier?: AutopilotNotifierPort;
  tasks?: AutopilotTaskPort;
  now?: () => number;
}

export interface SpawnSubWorkerRequest {
  backend?: AgentBackendId;
  prompt: string;
  readOnly?: boolean;
  worktree?: boolean;
}

export interface RaiseDecisionGateInput {
  title: string;
  question: string;
  options?: string[];
  allowCustom?: boolean;
}

export interface TerminalResumeInfo {
  command: string;
  cwd: string;
  hostId?: string;
}

export type ApprovalClassification =
  | { action: "auto_approve" }
  | { action: "require_approval"; risk: ApprovalRisk; reason: string };

interface ActiveRunEntry {
  controller: AbortController;
  promise: Promise<void>;
}

interface ActiveSubWorkerEntry {
  parentRunId: string;
  controller: AbortController;
  promise: Promise<void>;
}

interface PendingApprovalWaiter {
  runId: string;
  resolve: (approved: boolean) => void;
  reject: (error: Error) => void;
}

interface PendingDecisionWaiter {
  runId: string;
  resolve: (answer: string) => void;
  reject: (error: Error) => void;
}

/**
 * Classifies an Agent approval request under Moshi v0.9 Zero-Ceremony Autonomy:
 * - Hard-floor operations (push/merge/branch-delete/publish/release/prod/kubectl/terraform) always pause.
 * - Out-of-bounds paths outside `workPath` always pause.
 * - Normal work inside `workPath` auto-approves without ceremony.
 */
export function classifyAutopilotApproval(
  request: AgentApprovalRequest,
  workPath: string,
): ApprovalClassification {
  const riskText = (request.riskDetail || request.detail || "").trim();
  const risk = autopilotClassifyRisk(riskText, workPath);

  if (
    request.risk === "hard_floor" ||
    risk === "hard_floor" ||
    PROD_DEPLOY_HARD_FLOOR_PATTERNS.some((pattern) => pattern.test(riskText))
  ) {
    return {
      action: "require_approval",
      risk: "hard_floor",
      reason: "Hard-floor action requires human confirmation",
    };
  }

  const toolPaths = extractToolPaths(request.input);
  if (toolPaths.length > 0) {
    const outside = toolPaths.find((target) => !isPathInsideRoot(target, workPath));
    if (outside) {
      return {
        action: "require_approval",
        risk: "high",
        reason: `Out-of-bounds path outside workspace: ${outside}`,
      };
    }
  }

  if (riskText && pathsOutside(riskText, workPath)) {
    return {
      action: "require_approval",
      risk: "high",
      reason: "Command accesses paths outside the assigned workspace",
    };
  }

  return { action: "auto_approve" };
}

function extractToolPaths(input: Record<string, unknown> | undefined): string[] {
  if (!input) return [];
  const results: string[] = [];
  for (const key of ["file_path", "notebook_path", "path", "target_path"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) {
      results.push(value.trim());
    }
  }
  if (Array.isArray(input.locations)) {
    for (const item of input.locations) {
      if (item && typeof item === "object") {
        const locPath = (item as Record<string, unknown>).path;
        if (typeof locPath === "string" && locPath.trim()) {
          results.push(locPath.trim());
        }
      }
    }
  }
  return results;
}

function isPathInsideRoot(targetPath: string, root: string): boolean {
  if (targetPath === "/dev/null") return true;
  if (targetPath.startsWith("~") || /\$\{?HOME\b/u.test(targetPath)) return false;
  const normalizedRoot = resolve(root);
  const resolvedTarget = isAbsolute(targetPath)
    ? resolve(targetPath)
    : resolve(normalizedRoot, targetPath);
  const rel = relative(normalizedRoot, resolvedTarget);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function quotePosixWord(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/u.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function deriveRunTitle(goal: string): string {
  const firstLine = goal
    .trim()
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return "Autopilot Run";
  return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
}

function isRunActiveState(state: AutopilotRun["state"]): boolean {
  return (
    state === "preparing" ||
    state === "running" ||
    state === "verifying" ||
    state === "cross_reviewing"
  );
}

function isDirectLockBusyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "DirectLockBusyError" ||
    /direct_lock is already held/iu.test(error.message)
  );
}

/**
 * Direct Native Autopilot Execution Engine for Moshi v0.9.
 * Runs native Agent backends directly with deterministic Core verification,
 * optional cross-model read-only review, silent audit filtering, rate-limit
 * auto-resume, sub-worker orchestration, Decision Gates, and human-confirmed shipping.
 */
export class AutopilotEngine {
  private started = false;
  private stopping = false;
  private stopTimedOut = false;

  private readonly activeRuns = new Map<string, ActiveRunEntry>();
  private readonly activeSubWorkers = new Map<string, ActiveSubWorkerEntry>();
  private readonly activeCliVerifications = new Map<string, Set<Promise<unknown>>>();
  private readonly activeCliVerificationControllers = new Map<string, Set<AbortController>>();
  private readonly pendingApprovals = new Map<string, PendingApprovalWaiter>();
  private readonly pendingDecisions = new Map<string, PendingDecisionWaiter>();
  private readonly rateLimitTimers = new Map<string, NodeJS.Timeout>();
  private readonly rateLimitAttempts = new Map<string, number>();
  private readonly lockBackoffTimers = new Map<string, { projectId: string; timer: NodeJS.Timeout }>();
  private readonly pendingPrompts = new Map<string, string>();
  private readonly shippingRuns = new Set<string>();
  private readonly pauseRequested = new Set<string>();
  private readonly cancelRequested = new Set<string>();

  private readonly now: () => number;

  constructor(private readonly deps: AutopilotEngineDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  private get language(): Language | undefined {
    return this.deps.getLanguage?.() ?? this.deps.language;
  }

  private copy(english: string, chinese: string): string {
    return localized(this.language, english, chinese);
  }

  private copyWithEnglishDefault(english: string, chinese: string): string {
    return localized(this.language ?? "en", english, chinese);
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }

  private probingHosts = new Map<string, Promise<void>>();

  /** Starts the concurrency pump and recovers interrupted or rate-limited runs. */
  start(probes: ReadonlyMap<string, Promise<void>> = new Map()): void {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    this.stopTimedOut = false;

    const settings = this.deps.store.getSettings();
    const probing = this.probingHosts = new Map(probes);
    const deferredRollbacks = new Map<string, string[]>();
    const runs = this.deps.store.listRecoverableRuns();
    for (const run of runs) {
      if (isRunActiveState(run.state)) {
        this.deps.store.updateRun(run.id, {
          state: "queued",
          updatedAt: this.isoNow(),
        });
        this.recordEvent(run.id, "state", "Recovered interrupted run and re-queued");
      } else if (run.state === "failed" || run.state === "cancelled") {
        // The project may have been rebound since this worktree was created.
        const location = probing.size ? this.deps.store.getRun(run.id)?.worktree?.location : undefined;
        if (location?.kind === "ssh" && probing.has(location.hostId)) {
          const pending = deferredRollbacks.get(location.hostId) ?? [];
          pending.push(run.id);
          deferredRollbacks.set(location.hostId, pending);
        } else this.scheduleRollback(run.id);
      } else if (run.state === "rate_limited" && settings.autoResumeRateLimits) {
        const resetsAtMs = run.rateLimitResetsAt ? Date.parse(run.rateLimitResetsAt) : NaN;
        if (!Number.isFinite(resetsAtMs) || resetsAtMs <= this.now()) {
          this.deps.store.updateRun(run.id, {
            state: "queued",
            rateLimitResetsAt: undefined,
            updatedAt: this.isoNow(),
          });
          this.recordEvent(run.id, "rate_limit", "Rate-limit window elapsed; re-queued run");
        } else {
          this.scheduleRateLimitResume(run.id, resetsAtMs);
        }
      }
    }

    // Recover direct_lock ownership for all unshipped shared-directory runs (notably inbox_ready,
    // paused, waiting_decision, waiting_approval, rate_limited) before pumping the queue.
    const lockCandidates = this.deps.store
      .listDirectLockCandidates()
      .filter((run) => {
        if (run.readOnly || !run.worktree || run.worktree.cleaned) return false;
        if (terminalAutopilotStates.includes(run.state)) return false;
        if (run.worktree.mode !== "direct_lock" || !run.worktree.location) return false;
        const project = this.deps.store.getProject(run.projectId);
        if (!project) return false;
        try {
          this.assertWorktreeBinding(run, project);
          return true;
        } catch {
          return false;
        }
      })
      .sort((a, b) => {
        const aQueued = a.state === "queued" ? 1 : 0;
        const bQueued = b.state === "queued" ? 1 : 0;
        return aQueued - bQueued;
      });
    for (const run of lockCandidates) {
      try {
        const maybePromise = this.deps.worktrees.acquireLock?.(run.projectId, run.id);
        if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
          void (maybePromise as Promise<void>).catch(() => undefined);
        }
      } catch {
        // Lock is already held by another run; leave queued runs to back off in executeRun.
      }
    }

    for (const [hostId, ready] of probing) {
      void ready.then(() => {
        if (!this.started || this.probingHosts !== probing) return;
        probing.delete(hostId);
        for (const id of deferredRollbacks.get(hostId) ?? []) {
          const state = this.deps.store.getRun(id)?.state;
          if (state === "failed" || state === "cancelled") this.scheduleRollback(id);
        }
        this.pump();
      }).catch((error) => console.error("Autopilot host recovery failed", hostId, error));
    }
    this.emitChanged(undefined, "engine_started");
    this.pump();
  }

  /** Gracefully stops the engine, aborting active runs/sub-workers and awaiting settlement. */
  async stop(timeoutMs = 5_000): Promise<void> {
    this.stopping = true;
    this.started = false;

    for (const timer of this.rateLimitTimers.values()) {
      clearTimeout(timer);
    }
    this.rateLimitTimers.clear();

    for (const entry of this.lockBackoffTimers.values()) {
      clearTimeout(entry.timer);
    }
    this.lockBackoffTimers.clear();

    for (const [id, waiter] of this.pendingApprovals) {
      this.pendingApprovals.delete(id);
      waiter.reject(new Error("Autopilot engine stopping"));
    }
    for (const [id, waiter] of this.pendingDecisions) {
      this.pendingDecisions.delete(id);
      waiter.reject(new Error("Autopilot engine stopping"));
    }

    const parentIdsWithWorkers = new Set<string>();
    for (const entry of this.activeSubWorkers.values()) {
      parentIdsWithWorkers.add(entry.parentRunId);
      entry.controller.abort();
    }
    for (const [runId, controllers] of this.activeCliVerificationControllers) {
      parentIdsWithWorkers.add(runId);
      for (const controller of controllers) {
        controller.abort();
      }
    }
    for (const runId of this.activeCliVerifications.keys()) {
      parentIdsWithWorkers.add(runId);
    }
    for (const entry of this.activeRuns.values()) {
      entry.controller.abort();
    }

    const allPromises: Array<Promise<void>> = [
      ...[...this.activeRuns.values()].map((entry) => entry.promise),
      ...[...parentIdsWithWorkers].map((parentRunId) => this.settleSubWorkers(parentRunId, true)),
    ];
    if (allPromises.length === 0) return;

    let stopTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(allPromises),
      new Promise<void>((resolveTimer) => {
        stopTimer = setTimeout(() => {
          this.stopTimedOut = true;
          resolveTimer();
        }, Math.max(0, timeoutMs));
        stopTimer.unref?.();
      }),
    ]);
    if (stopTimer) clearTimeout(stopTimer);
  }

  /** Creates and enqueues a new Autopilot run. */
  enqueue(input: CreateRunInput): AutopilotRun {
    const project = this.deps.store.getProject(input.projectId);
    if (!project) {
      throw new Error(`Autopilot project not found: ${input.projectId}`);
    }
    this.requireNotDeleting(project);

    const settings = this.deps.store.getSettings();
    const kind = input.kind ?? "general";
    const readOnly = input.readOnly ?? kind === "audit";
    const createdAt = this.isoNow();

    const defaultBackend = project.defaultBackend ?? settings.defaultBackend;
    const backend = input.backend ?? defaultBackend;
    const model = input.model ?? (backend === defaultBackend ? project.defaultModel : undefined);
    const effort = input.effort ?? (backend === defaultBackend ? project.defaultEffort : undefined);
    const run: AutopilotRun = {
      id: randomUUID(),
      projectId: project.id,
      ...(input.loopId ? { loopId: input.loopId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      title: input.title?.trim() || deriveRunTitle(input.goal),
      goal: input.goal,
      kind,
      trigger: input.trigger ?? "manual",
      readOnly,
      backend,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      state: "queued",
      rounds: 0,
      maxRounds: settings.defaultMaxRounds,
      verifyRetries: 0,
      maxVerifyRetries: settings.defaultMaxVerifyRetries,
      reviewRetries: 0,
      maxReviewRetries: settings.defaultMaxReviewRetries,
      ...(input.verifyCommands !== undefined ? { verifyCommands: [...input.verifyCommands] } : {}),
      ...(input.crossReviewEnabled !== undefined
        ? { crossReviewEnabled: input.crossReviewEnabled }
        : {}),
      ...(input.fingerprint ? { fingerprint: input.fingerprint } : {}),
      unread: false,
      createdAt,
      updatedAt: createdAt,
    };

    const created = this.deps.store.createRun(run);
    this.recordEvent(created.id, "state", "Run queued");
    this.emitChanged([created.id], "run_enqueued");

    if (this.started && !this.stopping) {
      this.pump();
    }
    return created;
  }

  /** Resumes the same worktree and native Agent session with a user follow-up prompt. */
  followUp(runId: string, prompt: string, captures?: DesignModeCapture[]): AutopilotRun {
    return this.queueFollowUp(runId, prompt, captures);
  }

  private queueFollowUp(
    runId: string,
    prompt: string,
    captures?: DesignModeCapture[],
    beforeQueue?: () => { rollback: () => void; onQueued: () => void },
  ): AutopilotRun {
    if (this.shippingRuns.has(runId)) {
      throw new Error(this.copy("Delivery is in progress. Send the follow-up when it finishes.", "该任务正在执行交付操作，请稍候再追问"));
    }
    const run = this.requireRun(runId);
    if (run.state === "merged" || run.state === "discarded") {
      throw new Error(`Cannot follow up on a ${run.state} run (${runId})`);
    }
    if (this.activeRuns.has(runId)) {
      throw new Error(`Run ${runId} is currently executing; pause it before sending a follow-up`);
    }
    this.requireNotDeleting(this.requireProject(run.projectId), run);

    const parts: string[] = [];
    if (captures && captures.length > 0) {
      for (const capture of captures) {
        this.deps.browser?.recordCapture(runId, capture);
        const formatted = this.deps.browser
          ? this.deps.browser.formatCaptureForPrompt(capture)
          : formatCaptureForPrompt(capture);
        parts.push(formatted);
      }
    }
    if (prompt.trim()) {
      parts.push(prompt.trim());
    }
    const combinedPrompt = parts.join("\n\n");
    if (!combinedPrompt) {
      throw new Error("Follow-up prompt cannot be empty");
    }

    const prepared = beforeQueue?.();
    const settings = this.deps.store.getSettings();
    const nextMaxRounds =
      run.rounds >= run.maxRounds
        ? run.rounds + Math.max(5, settings.defaultMaxRounds)
        : run.maxRounds;

    let updated: AutopilotRun;
    try {
      updated = this.deps.store.updateRun(runId, {
        state: "queued",
        maxRounds: nextMaxRounds,
        verifyRetries: 0,
        reviewRetries: 0,
        failure: undefined,
        rateLimitResetsAt: undefined,
        finishedAt: undefined,
        unread: false,
        updatedAt: this.isoNow(),
      });
    } catch (error) {
      prepared?.rollback();
      throw error;
    }

    this.pendingPrompts.set(runId, combinedPrompt);
    this.pauseRequested.delete(runId);
    this.cancelRequested.delete(runId);
    this.clearRateLimitTimer(runId);

    // Record any batch details before announcing or starting the queued run.
    prepared?.onQueued();
    this.recordEvent(
      runId,
      "state",
      captures?.length
        ? `Follow-up queued with ${captures.length} Design Mode capture(s)`
        : "Follow-up queued",
    );
    this.emitChanged([runId], "run_follow_up");

    if (this.started && !this.stopping) {
      this.pump();
    }
    return updated;
  }

  /**
   * Queues a follow-up with all draft inline comments and marks the batch sent.
   */
  sendInlineComments(runId: string): AutopilotRun {
    if (this.shippingRuns.has(runId)) {
      throw new Error(this.copy("Delivery is in progress. Send the follow-up when it finishes.", "该任务正在执行交付操作，请稍候再追问"));
    }
    this.requireRun(runId);
    const drafts = this.deps.store
      .listComments(runId)
      .filter((comment) => comment.status === "draft");

    if (drafts.length === 0) {
      throw new Error(`No draft inline comments to send for run ${runId}`);
    }

    const formatted = formatInlineCommentsPrompt(drafts);
    return this.queueFollowUp(runId, formatted, undefined, () => {
      const markedIds: string[] = [];
      const rollback = (): void => {
        for (const id of markedIds) {
          try {
            this.deps.store.updateComment(id, { status: "draft" });
          } catch {
            // Best-effort rollback on storage failure.
          }
        }
      };
      try {
        for (const comment of drafts) {
          this.deps.store.updateComment(comment.id, { status: "sent" });
          markedIds.push(comment.id);
        }
      } catch (error) {
        rollback();
        throw error;
      }
      return {
        rollback,
        onQueued: () => {
          this.recordEvent(
            runId,
            "comment_batch",
            `Sent ${drafts.length} inline review comment(s) to Agent`,
            formatted,
          );
        },
      };
    });
  }

  pause(runId: string): AutopilotRun {
    const run = this.requireRun(runId);
    if (terminalAutopilotStates.includes(run.state)) {
      return run;
    }

    this.clearRateLimitTimer(runId);
    this.clearLockBackoff(runId);
    this.pauseRequested.add(runId);

    const active = this.activeRuns.get(runId);
    if (active) {
      active.controller.abort();
    }
    void this.settleSubWorkers(runId, true);
    this.rejectRunWaiters(runId, new Error("Run paused by user"));

    const updated = this.deps.store.updateRun(runId, {
      state: "paused",
      updatedAt: this.isoNow(),
    });
    this.recordEvent(runId, "state", "Run paused");
    this.emitChanged([runId], "run_paused");
    return updated;
  }

  resume(runId: string): AutopilotRun {
    if (this.shippingRuns.has(runId)) {
      throw new Error(this.copy("Delivery is in progress. Wait for it to finish.", "该任务正在执行交付操作，请稍候"));
    }
    const run = this.requireRun(runId);
    if (run.state === "merged" || run.state === "discarded" || run.state === "cancelled") {
      throw new Error(`Cannot resume a ${run.state} run (${runId})`);
    }
    if (run.state === "queued" || this.activeRuns.has(runId)) {
      return run;
    }
    this.requireNotDeleting(this.requireProject(run.projectId), run);

    this.clearRateLimitTimer(runId);
    this.clearLockBackoff(runId);
    this.pauseRequested.delete(runId);
    this.cancelRequested.delete(runId);

    const updated = this.deps.store.updateRun(runId, {
      state: "queued",
      ...(run.worktree?.cleaned ? {
        verifyRetries: 0,
        reviewRetries: 0,
        maxRounds: Math.max(run.maxRounds, run.rounds + this.deps.store.getSettings().defaultMaxRounds),
      } : {}),
      failure: undefined,
      rateLimitResetsAt: undefined,
      finishedAt: undefined,
      updatedAt: this.isoNow(),
    });
    this.recordEvent(runId, "state", "Run resumed");
    this.emitChanged([runId], "run_resumed");

    if (this.started && !this.stopping) {
      this.pump();
    }
    return updated;
  }

  cancel(runId: string): AutopilotRun {
    if (this.shippingRuns.has(runId)) {
      throw new Error(this.copy("Delivery is in progress. Wait for it to finish.", "该任务正在执行交付操作，请等待交付完成"));
    }
    const run = this.requireRun(runId);
    if (terminalAutopilotStates.includes(run.state)) return run;
    return this.cancelInternal(runId);
  }

  private cancelInternal(
    runId: string,
    options?: { skipLockRelease?: boolean },
  ): AutopilotRun {
    const run = this.requireRun(runId);
    this.clearRateLimitTimer(runId);
    this.clearLockBackoff(runId);
    this.cancelRequested.add(runId);
    this.pauseRequested.delete(runId);

    for (const decision of this.deps.store.listDecisions(runId)) {
      if (decision.status === "open") {
        this.deps.store.updateDecision(decision.id, {
          status: "cancelled",
          answeredAt: this.isoNow(),
        });
      }
    }
    for (const approval of this.deps.store.listApprovals(runId)) {
      if (approval.status === "open") {
        this.deps.store.updateApproval(approval.id, {
          status: "denied",
          decidedAt: this.isoNow(),
        });
      }
    }

    this.rejectRunWaiters(runId, new Error("Run cancelled"));

    const hadSubWorkers = this.hasActiveSubWorkers(runId) || this.hasActiveCliVerifications(runId);
    for (const [workerId, workerEntry] of this.activeSubWorkers) {
      if (workerEntry.parentRunId === runId) {
        workerEntry.controller.abort();
        this.deps.store.updateSubWorker(workerId, {
          state: "cancelled",
          finishedAt: this.isoNow(),
        });
      }
    }
    for (const verifyController of this.activeCliVerificationControllers.get(runId) ?? []) {
      verifyController.abort();
    }

    const active = this.activeRuns.get(runId);
    if (active) {
      active.controller.abort();
    }

    const settleWorkersPromise = this.settleSubWorkers(runId, true);

    const updated = this.deps.store.updateRun(runId, {
      state: "cancelled",
      rateLimitResetsAt: undefined,
      finishedAt: this.isoNow(),
      updatedAt: this.isoNow(),
    });

    if (run.worktree?.mode === "direct_lock" && !options?.skipLockRelease) {
      if (active || hadSubWorkers) {
        void Promise.allSettled([active?.promise ?? Promise.resolve(), settleWorkersPromise]).then(
          async () => {
            if (!this.shippingRuns.has(run.id)) {
              await this.deps.worktrees.releaseLock?.(run.projectId, run.id);
              this.wakeLockBackoffRuns(run.projectId);
            }
          },
        );
      } else {
        void Promise.resolve(this.deps.worktrees.releaseLock?.(run.projectId, run.id)).then(() => {
          this.wakeLockBackoffRuns(run.projectId);
        });
      }
    }

    if (!active && !options?.skipLockRelease) {
      this.scheduleRollback(runId);
    }

    this.recordEvent(runId, "state", "Run cancelled");
    this.emitChanged([runId], "run_cancelled");
    return updated;
  }

  /** Answers an open Decision Gate from Desktop or iPhone and unblocks the waiting run. */
  answerDecision(
    decisionId: string,
    answer: string,
    answeredBy: "desktop" | "mobile" = "desktop",
  ): DecisionGateRecord {
    const decision = this.deps.store.getDecision(decisionId);
    if (!decision) {
      throw new Error(`Decision gate not found: ${decisionId}`);
    }
    if (decision.status !== "open") {
      throw new Error(`Decision gate ${decisionId} is already ${decision.status}`);
    }

    const updated = this.deps.store.updateDecision(decisionId, {
      status: "answered",
      answer,
      answeredBy,
      answeredAt: this.isoNow(),
    });
    this.recordEvent(
      decision.runId,
      "decision",
      `Decision answered (${answeredBy}): ${decision.title}`,
      answer,
    );

    const waiter = this.pendingDecisions.get(decisionId);
    if (waiter) {
      this.pendingDecisions.delete(decisionId);
      waiter.resolve(answer);
    } else {
      // Recovered after a restart: re-queue the run with the user's decision as context.
      const run = this.deps.store.getRun(decision.runId);
      if (run && run.state === "waiting_decision") {
        this.pendingPrompts.set(
          run.id,
          `Decision Gate "${decision.title}" answered by user (${answeredBy}):\n${answer}\n\nPlease proceed based on this decision.`,
        );
        this.deps.store.updateRun(run.id, {
          state: "queued",
          updatedAt: this.isoNow(),
        });
        if (this.started && !this.stopping) {
          this.pump();
        }
      }
    }

    this.emitChanged([decision.runId], "decision_answered");
    return updated;
  }

  /** Approves or denies an open hard-floor / out-of-bounds approval request. */
  decideApproval(
    approvalId: string,
    decision: "approved" | "denied",
    decidedBy: "desktop" | "mobile" = "desktop",
  ): AutopilotApprovalRecord {
    const approval = this.deps.store.getApproval(approvalId);
    if (!approval) {
      throw new Error(`Approval record not found: ${approvalId}`);
    }
    if (approval.status !== "open") {
      throw new Error(`Approval ${approvalId} is already ${approval.status}`);
    }

    const updated = this.deps.store.updateApproval(approvalId, {
      status: decision,
      decidedBy,
      decidedAt: this.isoNow(),
    });
    this.recordEvent(
      approval.runId,
      "approval",
      `Approval ${decision} (${decidedBy}): ${approval.title}`,
      approval.detail,
    );

    const waiter = this.pendingApprovals.get(approvalId);
    if (waiter) {
      this.pendingApprovals.delete(approvalId);
      waiter.resolve(decision === "approved");
    } else {
      const run = this.deps.store.getRun(approval.runId);
      if (run && run.state === "waiting_approval") {
        if (decision === "approved") {
          this.deps.store.updateRun(run.id, {
            state: "queued",
            updatedAt: this.isoNow(),
          });
          if (this.started && !this.stopping) {
            this.pump();
          }
        } else {
          this.deps.store.updateRun(run.id, {
            state: "paused",
            updatedAt: this.isoNow(),
          });
        }
      }
    }

    this.emitChanged([approval.runId], "approval_decided");
    return updated;
  }

  /**
   * Raises a blocking Decision Gate (`moshi ask` or provider `ask`), notifies Desktop + Mobile,
   * and resolves once the user submits an answer.
   */
  raiseDecisionGate(
    runId: string,
    input: RaiseDecisionGateInput,
    signal?: AbortSignal,
  ): Promise<string> {
    const run = this.requireRun(runId);
    if (signal?.aborted) {
      return Promise.reject(new Error("Decision gate aborted"));
    }

    const record: DecisionGateRecord = {
      id: randomUUID(),
      runId: run.id,
      title: input.title,
      question: input.question,
      options: input.options ? [...input.options] : [],
      allowCustom: input.allowCustom ?? true,
      status: "open",
      createdAt: this.isoNow(),
    };

    this.deps.store.createDecision(record);
    this.deps.store.updateRun(run.id, {
      state: "waiting_decision",
      updatedAt: this.isoNow(),
    });
    this.recordEvent(run.id, "decision", record.title, record.question);
    this.emitChanged([run.id], "decision_opened");
    this.deps.notifier?.notify({
      kind: "waiting_decision",
      runId: run.id,
      title: record.title,
      body: record.question,
    });

    return new Promise<string>((resolveWait, rejectWait) => {
      const activeSignal = this.activeRuns.get(run.id)?.controller.signal;
      const cleanupListeners = (): void => {
        signal?.removeEventListener("abort", onAbort);
        activeSignal?.removeEventListener("abort", onAbort);
      };

      const onAbort = (): void => {
        if (!this.pendingDecisions.delete(record.id)) return;
        cleanupListeners();
        const current = this.deps.store.getDecision(record.id);
        if (current && current.status === "open") {
          this.deps.store.updateDecision(record.id, {
            status: "cancelled",
            answeredAt: this.isoNow(),
          });
        }
        rejectWait(new Error("Decision gate aborted"));
      };

      this.pendingDecisions.set(record.id, {
        runId: run.id,
        resolve: (answer) => {
          cleanupListeners();
          const currentRun = this.deps.store.getRun(run.id);
          if (currentRun && currentRun.state === "waiting_decision") {
            this.deps.store.updateRun(run.id, {
              state: "running",
              updatedAt: this.isoNow(),
            });
          }
          resolveWait(answer);
        },
        reject: (error) => {
          cleanupListeners();
          rejectWait(error);
        },
      });

      signal?.addEventListener("abort", onAbort, { once: true });
      if (activeSignal && activeSignal !== signal) {
        activeSignal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  /**
   * Spawns a governed sub-worker for `moshi worker spawn`.
   * Enforces `depth < settings.maxSubWorkerDepth` and read-only inheritance.
   */
  async spawnSubWorker(
    parentRunId: string,
    depth: number,
    req: SpawnSubWorkerRequest,
  ): Promise<SubWorkerRecord> {
    const parentRun = this.requireRun(parentRunId);
    const project = this.requireProject(parentRun.projectId);
    const settings = this.deps.store.getSettings();

    const parentEntry = this.activeRuns.get(parentRunId);
    if (
      this.stopping ||
      this.cancelRequested.has(parentRunId) ||
      this.pauseRequested.has(parentRunId) ||
      this.shippingRuns.has(parentRunId) ||
      !parentEntry ||
      parentEntry.controller.signal.aborted
    ) {
      throw new Error(`Parent run ${parentRunId} is no longer active`);
    }

    if (depth >= settings.maxSubWorkerDepth) {
      throw new Error(
        `Sub-worker depth limit exceeded (depth=${depth}, maxSubWorkerDepth=${settings.maxSubWorkerDepth})`,
      );
    }

    const readOnly = parentRun.readOnly || Boolean(req.readOnly);
    const backendId = req.backend ?? parentRun.backend;
    const backend = this.deps.backends.get(backendId);
    if (!backend) {
      throw new Error(`Sub-worker backend not registered: ${backendId}`);
    }
    if (readOnly && !backend.capabilities.enforcesReadOnly) {
      throw new Error(`Backend "${backendId}" cannot enforce read-only mode for sub-worker`);
    }

    const location = this.resolveLocation(project);
    if (!backend.capabilities.locations.includes(location.kind)) {
      throw new Error(`Backend "${backendId}" does not support location "${location.kind}"`);
    }

    const workerId = randomUUID();
    const initialCwd = parentRun.worktree?.workPath ?? project.path;

    const worker: SubWorkerRecord = {
      id: workerId,
      parentRunId,
      backend: backendId,
      prompt: req.prompt,
      readOnly,
      cwd: initialCwd,
      state: "running",
      createdAt: this.isoNow(),
    };
    this.deps.store.createSubWorker(worker);
    this.recordEvent(
      parentRunId,
      "worker",
      `Sub-worker spawned (${backendId}, depth ${depth + 1}${readOnly ? ", read-only" : ""})`,
      req.prompt.slice(0, 300),
    );
    this.emitChanged([parentRunId], "sub_worker_spawned");

    const controller = new AbortController();
    let detachParentAbort: (() => void) | undefined;
    if (parentEntry.controller.signal.aborted) {
      controller.abort(parentEntry.controller.signal.reason);
    } else {
      const onParentAbort = (): void => {
        controller.abort(parentEntry.controller.signal.reason);
      };
      parentEntry.controller.signal.addEventListener("abort", onParentAbort, { once: true });
      detachParentAbort = () => {
        parentEntry.controller.signal.removeEventListener("abort", onParentAbort);
      };
    }

    const allowedReadOnlyDomains = this.readOnlyDomainsForProject(project);

    const promise = (async () => {
      let subWorktree: ManagedRunWorktree | undefined;
      let releaseWorktree: (() => void) | undefined;
      let workspaceSucceeded = false;
      let childGrant: AutopilotControlGrant | undefined;
      try {
        if (controller.signal.aborted) {
          this.markSubWorkerCancelled(workerId, parentRunId, backendId);
          return;
        }

        await this.requireBackendAvailable(backend, location, initialCwd, controller.signal);
        controller.signal.throwIfAborted();
        let effectiveCwd = initialCwd;
        if (req.worktree && !readOnly) {
          subWorktree = await this.deps.worktrees.prepare({ ...project, isolation: "worktree" }, workerId, false, (pending) => {
            const host = this.workspaceHost(project);
            if (host !== "gone") releaseWorktree = holdWorktree(host, pending.rootPath ?? pending.workPath);
            subWorktree = pending;
          });
          effectiveCwd = subWorktree.workPath;
          this.deps.store.updateSubWorker(workerId, { cwd: effectiveCwd });
          if (controller.signal.aborted) {
            this.markSubWorkerCancelled(workerId, parentRunId, backendId);
            return;
          }
        }

        childGrant = await this.deps.control.issueGrant(parentRunId, depth + 1, {
          readOnly,
          workerId,
          location,
        });
        if (controller.signal.aborted) {
          this.markSubWorkerCancelled(workerId, parentRunId, backendId);
          return;
        }

        const workerPrompt = this.buildControlContextPrompt(
          req.prompt,
          childGrant,
          effectiveCwd,
          readOnly,
        );
        const workerEnv = this.buildControlEnv(childGrant, parentRunId);

        const runInput: AgentRunInput & AutopilotAgentRunExtras = {
          location,
          cwd: effectiveCwd,
          prompt: workerPrompt,
          readOnly,
          readOnlyPolicy: "autopilot",
          ...(allowedReadOnlyDomains?.length ? { allowedReadOnlyDomains } : {}),
          autoMode: true,
          extraEnv: workerEnv,
          ...(childGrant.sshExtraArgs?.length ? { sshExtraArgs: [...childGrant.sshExtraArgs] } : {}),
          signal: controller.signal,
          approve: (request, signal) =>
            this.handleApprovalRequest(parentRunId, effectiveCwd, request, signal),
          ask: (questions, signal) =>
            this.handleProviderQuestions(parentRunId, questions, signal),
        };
        const result = await backend.run(runInput);
        if (controller.signal.aborted) {
          this.markSubWorkerCancelled(workerId, parentRunId, backendId);
          return;
        }
        this.deps.store.updateSubWorker(workerId, {
          state: "completed",
          result: result.text,
          finishedAt: this.isoNow(),
        });
        workspaceSucceeded = true;
        this.recordEvent(
          parentRunId,
          "worker",
          `Sub-worker completed (${backendId})`,
          result.text.slice(0, 400),
        );
      } catch (error) {
        const cancelled = controller.signal.aborted;
        const message = error instanceof Error ? error.message : String(error);
        this.deps.store.updateSubWorker(workerId, {
          state: cancelled ? "cancelled" : "failed",
          error: message,
          finishedAt: this.isoNow(),
        });
        this.recordEvent(
          parentRunId,
          "worker",
          `Sub-worker ${cancelled ? "cancelled" : "failed"} (${backendId})`,
          message,
        );
      } finally {
        detachParentAbort?.();
        childGrant?.revoke?.();
        this.deps.control.revokeWorker?.(workerId);
        try {
          if (subWorktree?.ownerRef && !workspaceSucceeded) {
            await this.rollbackWorkspace(parentRunId, project, subWorktree);
          }
        } finally {
          releaseWorktree?.();
          this.activeSubWorkers.delete(workerId);
        }
        this.emitChanged([parentRunId], "sub_worker_finished");
      }
    })();

    // Register synchronously before any await so settleSubWorkers() never misses a bootstrapping worker.
    this.activeSubWorkers.set(workerId, { parentRunId, controller, promise });
    return worker;
  }

  /**
   * Executes a CLI-triggered `/v1/verify` suite tracked under the parent run's lifecycle so
   * abort/cancel/discard cleanly cancels and awaits verification before releasing locks or cleaning worktrees.
   */
  async runCliVerification(
    runId: string,
    commands?: string[],
    grantReadOnly?: boolean,
  ): Promise<RunVerificationRecord> {
    if (this.shippingRuns.has(runId)) {
      throw new Error(this.copy("Delivery is in progress. Wait for it to finish.", "该任务正在执行交付操作，请稍候"));
    }
    if (this.stopping || this.cancelRequested.has(runId) || this.pauseRequested.has(runId)) {
      throw new Error(`Run ${runId} is no longer active`);
    }

    const run = this.requireRun(runId);
    const project = this.requireProject(run.projectId);
    this.assertWorktreeBinding(run, project);
    const workspace: ManagedRunWorktree | undefined = run.worktree;
    if (workspace?.cleaned || workspace?.setupPending) throw new Error("Run workspace is unavailable");
    const location = this.resolveLocation(project);
    const cwd = run.worktree?.workPath ?? project.path;

    const activeEntry = this.activeRuns.get(runId);
    if (activeEntry?.controller.signal.aborted) {
      throw new Error(`Run ${runId} is aborted`);
    }

    const effectiveReadOnly = Boolean(grantReadOnly) || run.readOnly;
    const rawCmds =
      commands && commands.length > 0 ? commands : (run.verifyCommands ?? project.verifyCommands);
    const cmds = rawCmds.map((cmd) => cmd.trim()).filter(Boolean);

    for (const cmd of cmds) {
      if (autopilotClassifyRisk(cmd, cwd) === "hard_floor") {
        throw new Error(this.copy(`Verification cannot execute this high-risk command (${cmd})`, `硬底线拦截：不允许通过验证接口执行危险命令 (${cmd})`));
      }
      if (effectiveReadOnly) {
        const verdict = autopilotReadOnlyCommandVerdict(cmd, this.language);
        if (!verdict.allowed) {
          throw new Error(this.copy(`Read-only mode blocks this verification command: ${verdict.reason ?? cmd}`, `只读模式禁止执行该验证命令：${verdict.reason ?? cmd}`));
        }
      }
    }

    if (cmds.length === 0) {
      return {
        passed: true,
        attempt: run.verifyRetries + 1,
        at: this.isoNow(),
        checks: [],
      };
    }

    const verifyController = new AbortController();
    let detachParentAbort: (() => void) | undefined;
    if (activeEntry) {
      if (activeEntry.controller.signal.aborted) {
        verifyController.abort(activeEntry.controller.signal.reason);
      } else {
        const onParentAbort = (): void => {
          verifyController.abort(activeEntry.controller.signal.reason);
        };
        activeEntry.controller.signal.addEventListener("abort", onParentAbort, { once: true });
        detachParentAbort = () => {
          activeEntry.controller.signal.removeEventListener("abort", onParentAbort);
        };
      }
    }

    let verifications = this.activeCliVerifications.get(runId);
    if (!verifications) {
      verifications = new Set();
      this.activeCliVerifications.set(runId, verifications);
    }
    let controllers = this.activeCliVerificationControllers.get(runId);
    if (!controllers) {
      controllers = new Set();
      this.activeCliVerificationControllers.set(runId, controllers);
    }

    let resolveDone!: () => void;
    const trackingPromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    verifications.add(trackingPromise);
    controllers.add(verifyController);

    try {
      const record = await this.deps.verifier.runSuite(location, cwd, cmds, {
        attempt: run.verifyRetries + 1,
        signal: verifyController.signal,
      });
      if (!verifyController.signal.aborted) {
        this.deps.store.updateRun(runId, {
          lastVerification: record,
          updatedAt: this.isoNow(),
        });
        this.recordEvent(
          runId,
          "verify",
          record.passed ? this.copy("Independent verification passed (CLI)", "独立验证通过（CLI 触发）") : this.copy("Independent verification failed (CLI)", "独立验证未通过（CLI 触发）"),
          record.checks.map((c) => `$ ${c.command} -> exit ${c.exitCode}`).join("\n"),
        );
        this.emitChanged([runId], "run_cli_verified");
      }
      return record;
    } finally {
      detachParentAbort?.();
      controllers.delete(verifyController);
      if (controllers.size === 0) {
        this.activeCliVerificationControllers.delete(runId);
      }
      verifications.delete(trackingPromise);
      if (verifications.size === 0) {
        this.activeCliVerifications.delete(runId);
      }
      resolveDone();
    }
  }

  /** Awaits completion of a spawned sub-worker (`moshi worker wait`). */
  async waitSubWorker(workerId: string, timeoutMs = 10 * 60_000): Promise<SubWorkerRecord> {
    const existing = this.deps.store.getSubWorker(workerId);
    if (!existing) {
      throw new Error(`Sub-worker not found: ${workerId}`);
    }
    if (existing.state !== "running") {
      return existing;
    }

    const active = this.activeSubWorkers.get(workerId);
    if (!active) {
      return this.deps.store.getSubWorker(workerId) ?? existing;
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        active.promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Timed out waiting for sub-worker ${workerId} after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    const latest = this.deps.store.getSubWorker(workerId);
    if (!latest) {
      throw new Error(`Sub-worker disappeared: ${workerId}`);
    }
    return latest;
  }

  /** Executes a human-confirmed ship action: commit, create_pr, merge, or discard. */
  async ship(input: ShipRunInput): Promise<ShipRunResult> {
    if (this.shippingRuns.has(input.runId)) {
      throw new Error(this.copy("Delivery is in progress. Wait for it to finish.", "该任务正在执行交付操作，请稍候"));
    }

    const run = this.requireRun(input.runId);
    const project = this.requireProject(run.projectId);
    if (input.action !== "discard") {
      if (
        ACTIVE_EXECUTING_STATES.has(run.state) ||
        this.activeRuns.has(run.id) ||
        this.hasActiveSubWorkers(run.id) ||
        this.hasActiveCliVerifications(run.id)
      ) {
        throw new Error(
          `Cannot execute ship action "${input.action}" while run ${run.id} is active (state: ${run.state})`,
        );
      }
      this.assertWorktreeBinding(run, project);
      if (run.worktree?.cleaned) throw new Error("Run workspace has been removed");
    }

    this.shippingRuns.add(run.id);
    try {
      switch (input.action) {
        case "commit": {
          if (!run.worktree) {
            throw new Error(`Run ${run.id} has no prepared workspace to commit`);
          }
          const message = input.commitMessage?.trim() || `autopilot: ${run.title}`;
          const { commitSha } = await this.deps.worktrees.commitAll(project, run.worktree, message);
          this.recordEvent(run.id, "ship", `Committed changes (${commitSha.slice(0, 8)})`, message);
          this.emitChanged([run.id], "run_committed");
          return {
            ok: true,
            commitSha,
            message: `Committed changes as ${commitSha}`,
          };
        }

        case "create_pr": {
          if (!run.worktree) {
            throw new Error(`Run ${run.id} has no prepared workspace to open a PR/MR`);
          }
          if (!this.deps.forge) {
            throw new Error("Forge provider is not configured for creating PR/MR");
          }

          let commitSha: string | undefined;
          const dirty = this.deps.worktrees.hasUncommittedChanges
            ? await this.deps.worktrees.hasUncommittedChanges(project, run.worktree)
            : await this.deps.worktrees.hasChanges(project, run.worktree);
          if (dirty) {
            const commitMessage = input.commitMessage?.trim() || `autopilot: ${run.title}`;
            const committed = await this.deps.worktrees.commitAll(
              project,
              run.worktree,
              commitMessage,
            );
            commitSha = committed.commitSha;
          }

          const { branch } = await this.deps.worktrees.pushBranch(project, run.worktree);
          const targetBranch = input.targetBranch?.trim() || project.baseBranch || "main";
          const prTitle = input.prTitle?.trim() || run.title;
          const prBody = input.prBody?.trim() || this.buildDefaultPrBody(run);
          const forgeConfig = project.forge
            ? this.deps.store.getForge?.(project.forge.forgeId)
            : undefined;

          const pr = await this.deps.forge.createPullRequest({
            project,
            ...(forgeConfig ? { forge: forgeConfig } : {}),
            sourceBranch: branch,
            targetBranch,
            title: prTitle,
            body: prBody,
            cwd: run.worktree.workPath,
          });

          this.deps.store.updateRun(run.id, {
            state: "pr_opened",
            shipUrl: pr.url,
            unread: false,
            finishedAt: run.finishedAt ?? this.isoNow(),
            updatedAt: this.isoNow(),
          });
          if (run.worktree.mode === "direct_lock") {
            await this.deps.worktrees.releaseLock?.(project.id, run.id);
            this.wakeLockBackoffRuns(project.id);
          }
          this.recordEvent(run.id, "ship", `Opened PR/MR: ${pr.url}`);

          if (run.taskId) {
            await this.deps.tasks?.completeTask(run.taskId);
          }
          this.emitChanged([run.id], "run_pr_opened");

          return {
            ok: true,
            ...(commitSha ? { commitSha } : {}),
            url: pr.url,
            message: `Opened PR/MR: ${pr.url}`,
          };
        }

        case "merge": {
          if (!run.worktree) {
            throw new Error(`Run ${run.id} has no prepared workspace to merge`);
          }
          const dirty = this.deps.worktrees.hasUncommittedChanges
            ? await this.deps.worktrees.hasUncommittedChanges(project, run.worktree)
            : await this.deps.worktrees.hasChanges(project, run.worktree);
          if (dirty) {
            const commitMessage = input.commitMessage?.trim() || `autopilot: ${run.title}`;
            await this.deps.worktrees.commitAll(project, run.worktree, commitMessage);
          }

          const targetBranch = input.targetBranch?.trim() || project.baseBranch || "main";
          const merged = await this.deps.worktrees.mergeToBase(project, run.worktree, targetBranch);

          // Merged is merged: a worktree that has to stay does not undo it.
          let updatedWorktree = run.worktree;
          let kept: string | undefined;
          if (input.cleanWorktree) {
            try {
              await this.deps.worktrees.cleanup(project, run.worktree);
              updatedWorktree = { ...run.worktree, cleaned: true };
            } catch (error) {
              kept = error instanceof Error ? error.message : String(error);
            }
          }
          if (run.worktree.mode === "direct_lock") {
            await this.deps.worktrees.releaseLock?.(project.id, run.id);
            this.wakeLockBackoffRuns(project.id);
          }

          this.deps.store.updateRun(run.id, {
            state: "merged",
            worktree: updatedWorktree,
            unread: false,
            finishedAt: run.finishedAt ?? this.isoNow(),
            updatedAt: this.isoNow(),
          });
          this.recordEvent(run.id, "ship", `Merged into ${merged.targetBranch}`);
          if (kept) this.recordEvent(run.id, "ship", this.copyWithEnglishDefault("The worktree was kept", "工作树没有删除"), kept);

          if (run.taskId) {
            await this.deps.tasks?.completeTask(run.taskId);
          }
          this.emitChanged([run.id], "run_merged");

          return {
            ok: true,
            ...(merged.commitSha ? { commitSha: merged.commitSha } : {}),
            message: kept
              ? this.copyWithEnglishDefault(`Merged into ${merged.targetBranch}. The worktree was kept: ${kept}`, `已合并到 ${merged.targetBranch}，工作树没有删除：${kept}`)
              : `Merged into ${merged.targetBranch}`,
          };
        }

        case "discard": {
          const activeEntry = this.activeRuns.get(run.id);
          const hasChildren = this.hasActiveSubWorkers(run.id);
          const hasCliVerifications = this.hasActiveCliVerifications(run.id);
          if (
            activeEntry ||
            hasChildren ||
            hasCliVerifications ||
            ACTIVE_EXECUTING_STATES.has(run.state)
          ) {
            if (!terminalAutopilotStates.includes(run.state)) {
              this.cancelInternal(run.id, { skipLockRelease: true });
            }
            await Promise.allSettled([
              activeEntry ? activeEntry.promise : Promise.resolve(),
              this.settleSubWorkers(run.id, true),
            ]);
          }
          const latestRun = this.deps.store.getRun(run.id) ?? run;
          let updatedWorktree = latestRun.worktree;
          if (latestRun.worktree && !latestRun.worktree.cleaned) {
            if (latestRun.worktree.mode === "direct_lock" && !latestRun.worktree.location) {
              // direct_lock has no separate worktree directory to delete; release this run's lock safely below.
              updatedWorktree = { ...latestRun.worktree, cleaned: true };
            } else {
              if (!latestRun.worktree.location) {
                throw new Error("Legacy run workspace has no recorded host binding; cannot safely clean up an unverified host/workspace.");
              }
              // Always clean up on the host/repo that originally prepared the worktree, never a newly edited host.
              const cleanupProject: AutopilotProject = {
                ...project,
                location: latestRun.worktree.location,
                path: latestRun.worktree.repoPath || project.path,
              };
              await this.deps.worktrees.cleanup(cleanupProject, latestRun.worktree);
              updatedWorktree = { ...latestRun.worktree, cleaned: true };
            }
          }
          if (latestRun.worktree?.mode === "direct_lock") {
            await this.deps.worktrees.releaseLock?.(project.id, run.id);
            this.wakeLockBackoffRuns(project.id);
          }
          this.deps.browser?.clearRun?.(run.id);

          this.deps.store.updateRun(run.id, {
            state: "discarded",
            ...(updatedWorktree ? { worktree: updatedWorktree } : {}),
            unread: false,
            finishedAt: this.isoNow(),
            updatedAt: this.isoNow(),
          });
          this.recordEvent(run.id, "ship", "Discarded run and cleaned workspace");
          this.emitChanged([run.id], "run_discarded");

          return {
            ok: true,
            message: "Discarded run and cleaned workspace",
          };
        }

        default: {
          const unexpected: never = input.action;
          throw new Error(`Unsupported ship action: ${String(unexpected)}`);
        }
      }
    } finally {
      this.shippingRuns.delete(run.id);
      if (this.started && !this.stopping) {
        this.pump();
      }
    }
  }

  /** Builds a safe terminal command for handing a native session off to an interactive terminal. */
  terminalResumeCommand(runId: string): TerminalResumeInfo {
    const run = this.requireRun(runId);
    const project = this.requireProject(run.projectId);
    this.assertWorktreeBinding(run, project);
    if (run.worktree?.cleaned) throw new Error("Run workspace has been removed. Resume the run to create a new workspace.");
    const cwd = run.worktree?.workPath ?? project.path;
    const hostId = project.location.kind === "ssh" ? project.location.hostId : undefined;
    const sessionArg = run.sessionId ? quotePosixWord(run.sessionId) : undefined;

    let command: string;
    if (run.backend === "codex") {
      command = sessionArg ? `codex resume ${sessionArg}` : "codex";
    } else if (run.backend === "claude") {
      command = sessionArg ? `claude --resume ${sessionArg}` : "claude";
    } else if (run.backend === "deepseek") {
      command = sessionArg ? `opencode --session ${sessionArg}` : "opencode";
    } else {
      const bin = quotePosixWord(run.backend);
      command = sessionArg ? `${bin} --resume ${sessionArg}` : bin;
    }

    return {
      command,
      cwd,
      ...(hostId ? { hostId } : {}),
    };
  }

  /** Pumps queued runs up to `settings.maxConcurrentRuns`. */
  private pump(): void {
    if (!this.started || this.stopping) return;
    const maxConcurrent = Math.max(1, this.deps.store.getSettings().maxConcurrentRuns);
    if (this.activeRuns.size >= maxConcurrent) return;

    const queued = this.deps.store.listQueuedRunIds(
      maxConcurrent - this.activeRuns.size,
      [...this.activeRuns.keys(), ...this.shippingRuns.keys(), ...this.lockBackoffTimers.keys()],
      [...this.probingHosts.keys()],
    );
    for (const id of queued) {
      if (this.activeRuns.size >= maxConcurrent) break;
      this.startRunTask(id);
    }
  }

  private startRunTask(runId: string, rollbackOnly = false): void {
    const controller = new AbortController();
    const work = rollbackOnly ? this.finishRollback(runId) : this.executeRun(runId, controller);
    const promise = work.finally(() => {
      this.activeRuns.delete(runId);
      if (this.started && !this.stopping) {
        this.pump();
      }
    });
    this.activeRuns.set(runId, { controller, promise });
  }

  private rollbackCandidate(run: AutopilotRun | undefined): ManagedRunWorktree | undefined {
    const worktree: ManagedRunWorktree | undefined = run?.worktree;
    if (!run || run.readOnly || run.shipUrl || !worktree?.ownerRef || !worktree.location
      || worktree.cleaned || worktree.preserveOnFailure || worktree.rollbackAttempted) return undefined;
    return worktree;
  }

  private scheduleRollback(runId: string): void {
    if (!this.activeRuns.has(runId) && this.rollbackCandidate(this.deps.store.getRun(runId))) {
      this.startRunTask(runId, true);
    }
  }

  private async rollbackWorkspace(
    runId: string,
    project: AutopilotProject,
    worktree: ManagedRunWorktree,
  ): Promise<boolean> {
    if (this.isDeleting(project, worktree.rootPath ?? worktree.workPath)) {
      this.recordEvent(runId, "state", this.copyWithEnglishDefault("The worktree is already being deleted", "工作树正在删除，不再回滚"), worktree.rootPath);
      return false;
    }
    try {
      const result = await this.deps.worktrees.rollback(project, worktree);
      if (this.stopTimedOut) return false;
      if (result.status === "preserved") {
        this.recordEvent(runId, "state", this.copyWithEnglishDefault("Worktree preserved after failure", "任务失败后保留工作树"), result.reason ?? worktree.rootPath);
        return false;
      }
      const title = result.status === "removed"
        ? this.copyWithEnglishDefault("Rolled back failed worktree", "已回滚失败任务的工作树")
        : this.copyWithEnglishDefault("No owned worktree to roll back", "没有属于该任务的工作树可回滚");
      this.recordEvent(runId, "state", title, worktree.rootPath);
      return true;
    } catch (error) {
      if (this.stopTimedOut) return false;
      this.recordEvent(runId, "error", this.copyWithEnglishDefault("Worktree rollback failed", "工作树回滚失败"), error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  private async finishRollback(runId: string): Promise<void> {
    if (this.stopTimedOut) return;
    const run = this.deps.store.getRun(runId);
    const worktree = this.rollbackCandidate(run);
    if (!run || !worktree || this.shippingRuns.has(runId)) return;
    const project = this.deps.store.getProject(run.projectId);
    if (!project || !worktree.location) return;
    await this.settleSubWorkers(runId, true);
    if (this.stopTimedOut) return;
    const cleaned = await this.rollbackWorkspace(runId, {
      ...project, path: worktree.repoPath, location: worktree.location,
    }, worktree);
    if (this.stopTimedOut) return;
    const updatedWorktree: ManagedRunWorktree = { ...worktree, cleaned, rollbackAttempted: true };
    this.deps.store.updateRun(runId, {
      worktree: updatedWorktree,
      ...(cleaned ? { sessionId: undefined } : {}),
      updatedAt: this.isoNow(),
    });
    this.emitChanged([runId], "run_rollback_finished");
  }

  private hasActiveSubWorkers(parentRunId: string): boolean {
    for (const entry of this.activeSubWorkers.values()) {
      if (entry.parentRunId === parentRunId) return true;
    }
    return false;
  }

  private hasActiveCliVerifications(runId: string): boolean {
    const set = this.activeCliVerifications.get(runId);
    return Boolean(set && set.size > 0);
  }

  private markSubWorkerCancelled(
    workerId: string,
    parentRunId: string,
    backendId: AgentBackendId,
  ): void {
    const existing = this.deps.store.getSubWorker(workerId);
    if (!existing || existing.state === "running") {
      this.deps.store.updateSubWorker(workerId, {
        state: "cancelled",
        finishedAt: this.isoNow(),
      });
      this.recordEvent(parentRunId, "worker", `Sub-worker cancelled (${backendId})`);
    }
  }

  private readOnlyDomainsForProject(project: AutopilotProject): string[] | undefined {
    const forge = project.forge ? this.deps.store.getForge?.(project.forge.forgeId) : undefined;
    const rawBaseUrl = (forge?.baseUrl ?? project.forge?.baseUrl)?.trim();
    if (!rawBaseUrl) return undefined;
    try {
      const normalized = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(rawBaseUrl)
        ? rawBaseUrl
        : `https://${rawBaseUrl}`;
      const url = new URL(normalized);
      return url.hostname ? [url.hostname] : undefined;
    } catch {
      return undefined;
    }
  }

  private async settleSubWorkers(parentRunId: string, abortFirst: boolean): Promise<void> {
    while (true) {
      const matching: ActiveSubWorkerEntry[] = [];
      for (const entry of this.activeSubWorkers.values()) {
        if (entry.parentRunId === parentRunId) {
          matching.push(entry);
        }
      }
      const cliVerifications = [...(this.activeCliVerifications.get(parentRunId) ?? [])];
      if (matching.length === 0 && cliVerifications.length === 0) return;
      if (abortFirst) {
        for (const entry of matching) {
          entry.controller.abort();
        }
        for (const verifyController of this.activeCliVerificationControllers.get(parentRunId) ?? []) {
          verifyController.abort();
        }
      }
      await Promise.allSettled([
        ...matching.map((entry) => entry.promise),
        ...cliVerifications,
      ]);
    }
  }

  private scheduleLockBackoff(runId: string, projectId: string): void {
    this.clearLockBackoff(runId);
    const timer = setTimeout(() => {
      this.lockBackoffTimers.delete(runId);
      if (this.started && !this.stopping) {
        this.pump();
      }
    }, DIRECT_LOCK_RETRY_MS);
    timer.unref?.();
    this.lockBackoffTimers.set(runId, { projectId, timer });
  }

  private clearLockBackoff(runId: string): void {
    const existing = this.lockBackoffTimers.get(runId);
    if (existing) {
      clearTimeout(existing.timer);
      this.lockBackoffTimers.delete(runId);
    }
  }

  private wakeLockBackoffRuns(projectId: string): void {
    let wokeAny = false;
    for (const [runId, entry] of this.lockBackoffTimers.entries()) {
      if (entry.projectId === projectId) {
        clearTimeout(entry.timer);
        this.lockBackoffTimers.delete(runId);
        wokeAny = true;
      }
    }
    if (wokeAny && this.started && !this.stopping) {
      this.pump();
    }
  }

  private async requireBackendAvailable(backend: AgentBackend, location: AgentLocation, cwd: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    let availability: AgentAvailability;
    try {
      availability = location.kind === "ssh" && backend.id === "codex" && this.deps.hosts?.checkCodex
        ? await this.deps.hosts.checkCodex(location.host, cwd, signal)
        : await backend.availability();
    } catch (error) {
      availability = { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    signal.throwIfAborted();
    if (!availability.ok) {
      throw new Error(this.copyWithEnglishDefault(
        `Backend "${backend.label}" is unavailable. ${availability.reason} Choose an available Autopilot backend and try again.`,
        `后端「${backend.label}」不可用。${availability.reason}请选择可用的 Autopilot 后端后重试。`,
      ));
    }
  }

  /** Asked before a run is queued: one that failed later would roll its worktree back with a removal of its own. */
  private requireNotDeleting(project: AutopilotProject, run?: AutopilotRun): void {
    if ([project.path, run?.worktree?.cleaned ? undefined : run?.worktree?.workPath].some((path) => this.isDeleting(project, path))) {
      throw new Error(this.copy("This worktree is being deleted. Nothing new can start in it.", WORKTREE_DELETING));
    }
  }

  private isDeleting(project: AutopilotProject, path: string | undefined): boolean {
    const host = this.workspaceHost(project);
    return host !== "gone" && isWorktreeDeleting(host, path);
  }

  /** Undefined: this Mac. A host that is gone has its own error, once a run looks for it. */
  private workspaceHost(project: AutopilotProject): HostRecord | undefined | "gone" {
    return project.location.kind === "local" ? undefined : this.deps.hosts?.get(project.location.hostId) ?? "gone";
  }

  /** Ensures a prepared worktree still belongs to the project's current host and repository path. */
  private assertWorktreeBinding(run: AutopilotRun, project: AutopilotProject): void {
    const wt = run.worktree;
    if (!wt || wt.cleaned) return;
    if (!wt.location) {
      throw new Error("Legacy run workspace has no recorded host binding; start a new run instead of mixing host and old worktree/session.");
    }
    if (wt.location.kind !== project.location.kind
      || (wt.location.kind === "ssh" && project.location.kind === "ssh" && wt.location.hostId !== project.location.hostId)) {
      throw new Error("Project location changed since this run's workspace was prepared; start a new run instead of mixing host and old worktree/session.");
    }
    const norm = (p: string): string => p.replaceAll("\\", "/").replace(/\/+$/u, "");
    const boundPath = (path: string): string => {
      if (project.location.kind === "local") {
        try { return norm(realpathSync(path)); } catch { /* Keep the original path if unavailable. */ }
      }
      return norm(path);
    };
    const repo = boundPath(wt.repoPath);
    const proj = boundPath(project.path);
    if (repo && proj && proj !== repo && !proj.startsWith(`${repo}/`)) {
      throw new Error("Project path changed since this run's workspace was prepared; start a new run instead of reusing an old worktree/session.");
    }
  }

  /** Nothing deletes the run's directories while it is going. */
  private async executeRun(runId: string, controller: AbortController): Promise<void> {
    const held: Array<() => void> = [];
    try {
      await this.executeHeldRun(runId, controller, (project, path) => {
        const host = this.workspaceHost(project);
        if (host !== "gone") held.push(holdWorktree(host, path));
      });
    } finally {
      for (const release of held) release();
    }
  }

  private async executeHeldRun(runId: string, controller: AbortController, hold: (project: AutopilotProject, path: string) => void): Promise<void> {
    let project: AutopilotProject | undefined;
    let worktree: ManagedRunWorktree | undefined;
    let grant: AutopilotControlGrant | undefined;
    let deadlineTimer: NodeJS.Timeout | undefined;
    let deadlineExceeded = false;
    let durationLimitMessage = "Exceeded maximum duration budget";
    let lockHeldByThisRun = false;

    try {
      let run = this.requireRun(runId);
      project = this.requireProject(run.projectId);
      const settings = this.deps.store.getSettings();
      const location = this.resolveLocation(project);
      const backend = this.deps.backends.get(run.backend);

      // It may have waited in the queue since it was asked for.
      this.requireNotDeleting(project, run);
      hold(project, project.path);
      if (run.worktree && !run.worktree.cleaned) hold(project, run.worktree.workPath);
      if (!backend) {
        throw new Error(`Agent backend not registered: ${run.backend}`);
      }
      if (run.readOnly && !backend.capabilities.enforcesReadOnly) {
        throw new Error(`Backend "${run.backend}" does not enforce read-only mode`);
      }
      if (!backend.capabilities.locations.includes(location.kind)) {
        throw new Error(`Backend "${run.backend}" does not support ${location.kind} execution`);
      }
      await this.requireBackendAvailable(backend, location, project.path, controller.signal);

      // Incomplete setup is never reused as an agent workspace after a crash.
      const recordedWorktree: ManagedRunWorktree | undefined = run.worktree;
      if (recordedWorktree?.setupPending && !recordedWorktree.cleaned) {
        this.assertWorktreeBinding(run, project);
        await this.finishRollback(runId);
        if (this.stopTimedOut) return;
        run = this.requireRun(runId);
        if (!run.worktree?.cleaned) {
          throw new Error("Interrupted worktree setup could not be rolled back");
        }
      }

      if (controller.signal.aborted) return;
      if (!run.worktree || run.worktree.cleaned) {
        run = this.deps.store.updateRun(runId, {
          state: "preparing",
          startedAt: run.startedAt ?? this.isoNow(),
          updatedAt: this.isoNow(),
        });
        this.recordEvent(runId, "state", `Preparing workspace (${project.isolation})`);
        this.emitChanged([runId], "run_preparing");

        const prepared = await this.deps.worktrees.prepare(project, run.id, run.readOnly, (pending) => {
          if (controller.signal.aborted) throw controller.signal.reason;
          // Git lists it before its setup is done.
          hold(project!, pending.rootPath ?? pending.workPath);
          this.deps.store.updateRun(runId, { worktree: pending, updatedAt: this.isoNow() });
        });
        if (this.stopTimedOut) return;
        worktree = { ...prepared, location: prepared.location ?? project.location };
        hold(project, worktree.workPath);
        if (project.isolation === "direct_lock" && !run.readOnly) {
          lockHeldByThisRun = true;
        }
        run = this.deps.store.updateRun(runId, {
          worktree,
          updatedAt: this.isoNow(),
        });
      } else {
        this.assertWorktreeBinding(run, project);
        worktree = run.worktree;
        if (worktree.mode === "direct_lock" && !run.readOnly) {
          if (this.deps.worktrees.acquireLock) {
            await this.deps.worktrees.acquireLock(project.id, run.id);
          } else {
            worktree = await this.deps.worktrees.prepare(project, run.id, false);
            run = this.deps.store.updateRun(runId, {
              worktree,
              updatedAt: this.isoNow(),
            });
          }
          lockHeldByThisRun = true;
        }
      }

      if (controller.signal.aborted) return;

      // 2. Issue per-run moshi CLI control grant
      grant = await this.deps.control.issueGrant(run.id, 0, {
        readOnly: run.readOnly,
        location,
      });
      const controlEnv = this.buildControlEnv(grant, run.id);

      const verifyCommands = (run.verifyCommands ?? project.verifyCommands)
        .map((cmd) => cmd.trim())
        .filter(Boolean);
      const crossReviewEnabled = run.crossReviewEnabled ?? project.crossReviewEnabled;
      const allowedReadOnlyDomains = this.readOnlyDomainsForProject(project);

      durationLimitMessage = `Exceeded maximum duration budget (${settings.maxDurationMinutes}m)`;
      const deadlineMs = this.now() + settings.maxDurationMinutes * 60_000;
      const scheduleDeadlineTimer = (): void => {
        const remainingMs = deadlineMs - this.now();
        if (remainingMs <= 0) {
          deadlineExceeded = true;
          controller.abort(new Error(durationLimitMessage));
          return;
        }
        const delayMs = Math.min(MAX_SET_TIMEOUT_MS, remainingMs);
        deadlineTimer = setTimeout(() => {
          deadlineTimer = undefined;
          if (this.now() >= deadlineMs || delayMs < MAX_SET_TIMEOUT_MS) {
            deadlineExceeded = true;
            controller.abort(new Error(durationLimitMessage));
          } else {
            scheduleDeadlineTimer();
          }
        }, delayMs);
        deadlineTimer.unref?.();
      };
      scheduleDeadlineTimer();

      let activeSessionId = run.sessionId;
      let currentPrompt = this.consumeInitialTurnPrompt(run, grant, worktree.workPath);

      // 3. Direct Native Execution Loop (Turn -> Verify -> Cross-Review -> Repair Retry)
      while (!controller.signal.aborted) {
        run = this.requireRun(runId);

        if (run.rounds >= run.maxRounds) {
          throw new Error(`Exceeded maximum rounds budget (${run.maxRounds})`);
        }
        if (this.now() > deadlineMs) {
          deadlineExceeded = true;
          throw new Error(durationLimitMessage);
        }

        const nextRound = run.rounds + 1;
        run = this.deps.store.updateRun(runId, {
          state: "running",
          rounds: nextRound,
          startedAt: run.startedAt ?? this.isoNow(),
          updatedAt: this.isoNow(),
        });
        this.recordEvent(runId, "turn", `Agent turn #${nextRound} (${backend.id})`);
        this.emitChanged([runId], "run_running");

        const seenEvents = new Set<string>();
        const runInput: AgentRunInput & AutopilotAgentRunExtras = {
          location,
          cwd: worktree.workPath,
          prompt: currentPrompt,
          ...(activeSessionId ? { sessionId: activeSessionId } : {}),
          ...(run.model ? { model: run.model } : {}),
          ...(run.effort ? { effort: run.effort } : {}),
          readOnly: run.readOnly,
          readOnlyPolicy: "autopilot",
          ...(allowedReadOnlyDomains?.length ? { allowedReadOnlyDomains } : {}),
          autoMode: true,
          extraEnv: controlEnv,
          ...(grant.sshExtraArgs?.length ? { sshExtraArgs: [...grant.sshExtraArgs] } : {}),
          signal: controller.signal,
          approve: (request, signal) =>
            this.handleApprovalRequest(runId, worktree!.workPath, request, signal),
          ask: (questions, signal) =>
            this.handleProviderQuestions(runId, questions, signal),
          onSession: (sessionId) => {
            activeSessionId = sessionId;
            this.deps.store.updateRun(runId, {
              sessionId,
              updatedAt: this.isoNow(),
            });
          },
          onBlocked: (action) => {
            const reason = this.language === "en"
              ? (action.command ? autopilotReadOnlyCommandVerdict(action.command, "en").reason : undefined)
                ?? "Read-only mode blocks this action"
              : action.reason;
            this.recordEvent(
              runId,
              "tool",
              `Read-only blocked ${action.tool}`,
              action.command ? `${action.command}: ${reason}` : reason,
            );
          },
          onEvent: (key, event) => {
            if (seenEvents.has(key)) return;
            seenEvents.add(key);
            this.recordAgentEvent(runId, event);
          },
        };
        const turnResult = await backend.run(runInput);
        if (this.stopTimedOut) return;

        // Reset unknown rate-limit backoff counter after a successful turn.
        this.rateLimitAttempts.delete(runId);

        if (turnResult.sessionId) {
          activeSessionId = turnResult.sessionId;
        }
        const summary = turnResult.text.trim() || run.summary;
        run = this.deps.store.updateRun(runId, {
          ...(activeSessionId ? { sessionId: activeSessionId } : {}),
          ...(summary ? { summary } : {}),
          updatedAt: this.isoNow(),
        });

        if (deadlineExceeded) throw new Error(durationLimitMessage);
        if (controller.signal.aborted) return;

        // Ensure all child sub-workers have finished before verification, cross-review, or finalizing.
        await this.settleSubWorkers(runId, false);
        if (deadlineExceeded) throw new Error(durationLimitMessage);
        if (controller.signal.aborted) return;

        // 4. Deterministic Core Verify-and-Retry Loop
        if (!run.readOnly && verifyCommands.length > 0) {
          run = this.deps.store.updateRun(runId, {
            state: "verifying",
            updatedAt: this.isoNow(),
          });
          this.recordEvent(
            runId,
            "verify",
            `Running verification (${verifyCommands.length} command${verifyCommands.length === 1 ? "" : "s"})`,
          );
          this.emitChanged([runId], "run_verifying");

          const attempt = run.verifyRetries + 1;
          const verification = await this.deps.verifier.runSuite(
            location,
            worktree.workPath,
            verifyCommands,
            {
              attempt,
              stopOnFailure: true,
              signal: controller.signal,
            },
          );

          if (this.stopTimedOut) return;
          run = this.deps.store.updateRun(runId, {
            lastVerification: verification,
            updatedAt: this.isoNow(),
          });

          if (deadlineExceeded) throw new Error(durationLimitMessage);
          if (controller.signal.aborted) return;

          if (!verification.passed) {
            const failedCheck = verification.checks.find((c) => c.exitCode !== 0);
            this.recordEvent(
              runId,
              "verify",
              this.copyWithEnglishDefault(`Verification failed (attempt ${attempt})`, `验证未通过（第 ${attempt} 次）`),
              failedCheck
                ? `${failedCheck.command} (exit ${failedCheck.exitCode})\n${failedCheck.output.slice(-2_000)}`
                : "Verification command failed",
            );

            if (run.verifyRetries < run.maxVerifyRetries) {
              const nextRetries = run.verifyRetries + 1;
              run = this.deps.store.updateRun(runId, {
                verifyRetries: nextRetries,
                updatedAt: this.isoNow(),
              });
              currentPrompt = this.buildVerifyFailurePrompt(
                verification,
                nextRetries,
                run.maxVerifyRetries,
              );
              continue;
            }

            const failureMsg = failedCheck
              ? this.copyWithEnglishDefault(
                  `Verification failed after ${attempt} attempt(s): \`${failedCheck.command}\` exited with code ${failedCheck.exitCode}`,
                  `验证 ${attempt} 次后仍未通过：\`${failedCheck.command}\` 的退出码为 ${failedCheck.exitCode}`,
                )
              : this.copyWithEnglishDefault(`Verification failed after ${attempt} attempt(s)`, `验证 ${attempt} 次后仍未通过`);
            await this.settleSubWorkers(runId, true);
            this.failRun(runId, failureMsg, false);
            return;
          }

          this.recordEvent(runId, "verify", this.copyWithEnglishDefault(
            `Verification passed (attempt ${attempt})`, `验证通过（第 ${attempt} 次）`,
          ));
        }

        // 5. Optional Cross-Model Read-Only Review
        if (!run.readOnly && crossReviewEnabled) {
          run = this.deps.store.updateRun(runId, {
            state: "cross_reviewing",
            updatedAt: this.isoNow(),
          });
          this.recordEvent(runId, "cross_review", "Running cross-model read-only review");
          this.emitChanged([runId], "run_cross_reviewing");

          const reviewAttempt = run.reviewRetries + 1;
          const review = await this.deps.verifier.runCrossReview({
            language: this.language,
            authorBackend: run.backend,
            preferredReviewer: project.crossReviewBackend ?? settings.defaultCrossReviewBackend,
            location,
            cwd: worktree.workPath,
            goal: run.goal,
            summary: run.summary ?? "",
            ...(worktree.baseCommit ? { baseCommit: worktree.baseCommit } : {}),
            ...(project.crossReviewSpec ? { spec: project.crossReviewSpec } : {}),
            attempt: reviewAttempt,
            signal: controller.signal,
          });

          if (deadlineExceeded) throw new Error(durationLimitMessage);
          if (controller.signal.aborted) return;

          if (review) {
            run = this.deps.store.updateRun(runId, {
              lastCrossReview: review,
              updatedAt: this.isoNow(),
            });
            this.recordEvent(
              runId,
              "cross_review",
              `Cross-review verdict: ${review.verdict} (${review.backend})`,
              review.findings,
            );

            if (review.verdict === "changes_requested") {
              if (run.reviewRetries < run.maxReviewRetries) {
                const nextReviewRetries = run.reviewRetries + 1;
                run = this.deps.store.updateRun(runId, {
                  reviewRetries: nextReviewRetries,
                  updatedAt: this.isoNow(),
                });
                currentPrompt = this.buildCrossReviewRepairPrompt(
                  review,
                  nextReviewRetries,
                  run.maxReviewRetries,
                );
                continue;
              }
              this.recordEvent(
                runId,
                "cross_review",
                `Cross-review retry limit reached (${run.maxReviewRetries}); escalating to Review Inbox`,
              );
            }
          } else {
            this.recordEvent(
              runId,
              "cross_review",
              "Cross-review skipped (no alternate read-only backend available)",
            );
          }
        }

        // Ensure no sub-workers remain active before finalizing run state.
        await this.settleSubWorkers(runId, false);
        if (deadlineExceeded) throw new Error(durationLimitMessage);
        if (controller.signal.aborted) return;

        // 6. Strict Evidence Gate & Silent Filtering
        const findings = this.deps.store.listFindings(runId);
        const hasCodeChanges = run.readOnly
          ? false
          : await this.deps.worktrees.hasChanges(project, worktree).catch(() => false);

        if (deadlineExceeded) throw new Error(durationLimitMessage);
        if (controller.signal.aborted) return;
        const preservedWorkspace: ManagedRunWorktree | undefined = worktree.ownerRef
          ? { ...worktree, preserveOnFailure: true }
          : undefined;
        const isSilentAudit =
          (run.kind === "audit" || run.readOnly) && findings.length === 0 && !hasCodeChanges;

        if (isSilentAudit) {
          this.deps.store.updateRun(runId, {
            state: "silent_done",
            ...(preservedWorkspace ? { worktree: preservedWorkspace } : {}),
            unread: false,
            finishedAt: this.isoNow(),
            updatedAt: this.isoNow(),
          });
          this.recordEvent(runId, "state", this.copyWithEnglishDefault(
            "Completed silently (0 findings, no code changes)", "任务已完成，未发现问题或代码改动",
          ));
          this.emitChanged([runId], "run_silent_done");
          return;
        }

        const finalized = this.deps.store.updateRun(runId, {
          state: "inbox_ready",
          ...(preservedWorkspace ? { worktree: preservedWorkspace } : {}),
          unread: true,
          finishedAt: this.isoNow(),
          updatedAt: this.isoNow(),
        });
        this.recordEvent(runId, "state", this.copyWithEnglishDefault("Ready for review in Inbox", "任务已进入待审核列表"));
        this.emitChanged([runId], "run_inbox_ready");
        this.deps.notifier?.notify({
          kind: "inbox_ready",
          runId,
          title: finalized.title,
          body: finalized.summary?.slice(0, 240) || this.copyWithEnglishDefault("Autopilot run is ready for review.", "Autopilot 任务已准备好审核。"),
        });
        return;
      }

      if (deadlineExceeded) {
        throw new Error(durationLimitMessage);
      }
    } catch (error) {
      if (this.stopping) return;

      if (isDirectLockBusyError(error) && project) {
        const message = error instanceof Error ? error.message : String(error);
        this.deps.store.updateRun(runId, {
          state: "queued",
          updatedAt: this.isoNow(),
        });
        this.recordEvent(runId, "state", "Waiting for project direct_lock", message);
        this.scheduleLockBackoff(runId, project.id);
        this.emitChanged([runId], "run_lock_waiting");
        return;
      }

      const currentRun = this.deps.store.getRun(runId);
      if (
        !deadlineExceeded &&
        (this.pauseRequested.has(runId) ||
          this.cancelRequested.has(runId) ||
          currentRun?.state === "paused" ||
          currentRun?.state === "cancelled")
      ) {
        return;
      }

      // 7. Usage-Limit Auto-Resume
      if (!deadlineExceeded && error instanceof AgentUsageLimitError) {
        this.handleRateLimitError(runId, error);
        return;
      }

      await this.settleSubWorkers(runId, true);
      const message = deadlineExceeded
        ? durationLimitMessage
        : error instanceof Error
          ? error.message
          : String(error);
      this.failRun(runId, message, false);
    } finally {
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
      }
      await this.settleSubWorkers(runId, true);
      if (grant) {
        grant.revoke?.();
        this.deps.control.revokeGrant?.(runId);
      }
      // Retain direct_lock across inbox_ready, paused, rate_limited, waiting_decision, and
      // waiting_approval so unshipped shared-directory changes are protected until terminal cleanup.
      const finalRun = this.stopTimedOut ? undefined : this.deps.store.getRun(runId);
      const finalState = finalRun?.state;
      if (finalState === "failed" || finalState === "cancelled") {
        await this.finishRollback(runId);
      }
      if (project && finalState && terminalAutopilotStates.includes(finalState)
        && (lockHeldByThisRun || worktree?.mode === "direct_lock" || finalRun?.worktree?.mode === "direct_lock")) {
        await this.deps.worktrees.releaseLock?.(project.id, runId);
        this.wakeLockBackoffRuns(project.id);
      }
      this.pauseRequested.delete(runId);
      this.cancelRequested.delete(runId);
    }
  }

  private handleRateLimitError(runId: string, error: AgentUsageLimitError): void {
    const run = this.deps.store.getRun(runId);
    if (!run) return;

    let resetsAtMs: number;
    if (typeof error.resetsAt === "number" && Number.isFinite(error.resetsAt) && error.resetsAt > 0) {
      resetsAtMs = error.resetsAt + RATE_LIMIT_SAFETY_MARGIN_MS;
      this.rateLimitAttempts.delete(runId);
    } else {
      const attemptIndex = this.rateLimitAttempts.get(runId) ?? 0;
      const backoffMin =
        RATE_LIMIT_BACKOFF_MINUTES[Math.min(attemptIndex, RATE_LIMIT_BACKOFF_MINUTES.length - 1)];
      this.rateLimitAttempts.set(runId, attemptIndex + 1);
      resetsAtMs = this.now() + backoffMin * 60_000;
    }

    const resetsAtIso = new Date(resetsAtMs).toISOString();
    this.deps.store.updateRun(runId, {
      state: "rate_limited",
      rateLimitResetsAt: resetsAtIso,
      failure: error.message,
      updatedAt: this.isoNow(),
    });
    this.recordEvent(
      runId,
      "rate_limit",
      `Rate limited; auto-resume scheduled for ${resetsAtIso}`,
      error.message,
    );
    this.emitChanged([runId], "run_rate_limited");
    this.deps.notifier?.notify({
      kind: "rate_limited",
      runId,
      title: run.title,
      body: `Usage limit reached; scheduled to resume at ${resetsAtIso}.`,
    });

    if (this.deps.store.getSettings().autoResumeRateLimits && !this.stopping) {
      this.scheduleRateLimitResume(runId, resetsAtMs);
    }
  }

  private scheduleRateLimitResume(runId: string, resetsAtMs: number): void {
    this.clearRateLimitTimer(runId);
    const delayMs = Math.min(MAX_SET_TIMEOUT_MS, Math.max(0, resetsAtMs - this.now()));
    const timer = setTimeout(() => {
      this.rateLimitTimers.delete(runId);
      if (this.stopping || !this.started) return;
      const current = this.deps.store.getRun(runId);
      if (!current || current.state !== "rate_limited") return;

      this.deps.store.updateRun(runId, {
        state: "queued",
        rateLimitResetsAt: undefined,
        failure: undefined,
        updatedAt: this.isoNow(),
      });
      this.recordEvent(runId, "rate_limit", "Auto-resuming run after usage-limit cooldown");
      this.emitChanged([runId], "run_rate_limit_resumed");
      this.pump();
    }, delayMs);

    this.rateLimitTimers.set(runId, timer);
  }

  private clearRateLimitTimer(runId: string): void {
    const existing = this.rateLimitTimers.get(runId);
    if (existing) {
      clearTimeout(existing);
      this.rateLimitTimers.delete(runId);
    }
  }

  private async handleApprovalRequest(
    runId: string,
    workPath: string,
    request: AgentApprovalRequest,
    signal: AbortSignal,
  ): Promise<AgentApprovalAnswer> {
    if (signal.aborted) return false;

    const verdict = classifyAutopilotApproval(request, workPath);
    if (verdict.action === "auto_approve") {
      return true;
    }

    const record: AutopilotApprovalRecord = {
      id: randomUUID(),
      runId,
      title: request.title,
      detail: `${request.detail}\n\n(${verdict.reason})`,
      risk: verdict.risk,
      status: "open",
      createdAt: this.isoNow(),
    };

    this.deps.store.createApproval(record);
    this.deps.store.updateRun(runId, {
      state: "waiting_approval",
      updatedAt: this.isoNow(),
    });
    this.recordEvent(runId, "approval", `Approval required: ${record.title}`, record.detail);
    this.emitChanged([runId], "approval_opened");
    this.deps.notifier?.notify({
      kind: "waiting_approval",
      runId,
      title: record.title,
      body: verdict.reason,
    });

    const approved = await new Promise<boolean>((resolveWait, rejectWait) => {
      const onAbort = (): void => {
        if (!this.pendingApprovals.delete(record.id)) return;
        const current = this.deps.store.getApproval(record.id);
        if (current && current.status === "open") {
          this.deps.store.updateApproval(record.id, {
            status: "denied",
            decidedAt: this.isoNow(),
          });
        }
        rejectWait(new Error("Approval aborted"));
      };

      this.pendingApprovals.set(record.id, {
        runId,
        resolve: (value) => {
          signal.removeEventListener("abort", onAbort);
          resolveWait(value);
        },
        reject: (error) => {
          signal.removeEventListener("abort", onAbort);
          rejectWait(error);
        },
      });

      signal.addEventListener("abort", onAbort, { once: true });
    });

    if (!signal.aborted) {
      const currentRun = this.deps.store.getRun(runId);
      if (currentRun && currentRun.state === "waiting_approval") {
        this.deps.store.updateRun(runId, {
          state: "running",
          updatedAt: this.isoNow(),
        });
        this.emitChanged([runId], "run_running");
      }
    }

    return approved;
  }

  private async handleProviderQuestions(
    runId: string,
    questions: NativeAgentQuestion[],
    signal: AbortSignal,
  ): Promise<Record<string, string[]>> {
    if (questions.length === 0) return {};

    const first = questions[0];
    const questionText =
      questions.length === 1
        ? first.question
        : questions.map((q, i) => `${i + 1}. ${q.header ? `[${q.header}] ` : ""}${q.question}`).join("\n");

    const answer = await this.raiseDecisionGate(
      runId,
      {
        title: first.header || "Agent Decision Needed",
        question: questionText,
        options: first.options.map((opt) => opt.label),
        allowCustom: first.allowOther ?? true,
      },
      signal,
    );

    const mapped: Record<string, string[]> = {};
    for (const q of questions) {
      mapped[q.id] = [answer];
    }
    return mapped;
  }

  private consumeInitialTurnPrompt(
    run: AutopilotRun,
    grant: AutopilotControlGrant,
    workPath: string,
  ): string {
    const pending = this.pendingPrompts.get(run.id);
    if (pending !== undefined) {
      this.pendingPrompts.delete(run.id);
      return this.buildControlContextPrompt(pending, grant, workPath, run.readOnly);
    }

    if (run.sessionId && run.rounds > 0) {
      return this.buildControlContextPrompt(
        this.copyWithEnglishDefault("Continue working on the task from where you left off.", "请从上次中断的位置继续完成任务。"),
        grant,
        workPath,
        run.readOnly,
      );
    }

    const sections: string[] = [
      this.copyWithEnglishDefault(
        `You are executing ELO Autopilot Run "${run.title}" (kind: ${run.kind}).`,
        `你正在执行 ELO Autopilot 任务「${run.title}」（类型：${run.kind}）。`,
      ),
      this.copyWithEnglishDefault(`Workspace: ${workPath}`, `工作区：${workPath}`),
      run.readOnly
        ? this.copyWithEnglishDefault(
            "Mode: READ-ONLY audit/patrol. Do not modify files or repository state. Record any verified findings with `moshi finding add`. If no real issues exist, state clearly that no findings were discovered.",
            "模式：只读审核。不要修改文件或仓库状态。用 `moshi finding add` 记录已验证的问题。如果没有问题，请明确说明。",
          )
        : this.copyWithEnglishDefault(
            "Mode: Autonomous isolated workspace. Implement the solution directly without asking for plan approval unless blocked on an ambiguous product decision (use `moshi ask`).",
            "模式：自主执行。请在隔离工作区直接实施方案；遇到无法判断的产品决策时，用 `moshi ask` 提问。",
          ),
      this.copyWithEnglishDefault(`Goal:\n${run.goal}`, `任务目标：\n${run.goal}`),
    ];

    return this.buildControlContextPrompt(sections.join("\n\n"), grant, workPath, run.readOnly);
  }

  private buildControlEnv(grant: AutopilotControlGrant, runId: string): Record<string, string> {
    if (grant.extraEnv) {
      return { ...grant.extraEnv };
    }
    return {
      MOSHI_API_URL: grant.apiUrl,
      MOSHI_RUN_TOKEN: grant.token,
      MOSHI_RUN_ID: runId,
      ...(grant.cliPath ? { MOSHI_CLI_COMMAND: grant.cliPath } : {}),
    };
  }

  private buildControlContextPrompt(
    basePrompt: string,
    grant: AutopilotControlGrant,
    workPath: string,
    readOnly: boolean,
  ): string {
    const cliBin = grant.cliPath ? quotePosixWord(grant.cliPath) : "moshi";

    return [
      basePrompt,
      ...(this.language ? [this.copyWithEnglishDefault("Respond in English.", "请使用简体中文回复。")] : []),
      ...(readOnly && this.language ? [autopilotReadOnlyNote(this.language)] : []),
      [
        "---",
        this.copyWithEnglishDefault("Moshi Control CLI context (use `--json` for structured output):", "Moshi 控制 CLI（使用 `--json` 获取结构化输出）："),
        this.copyWithEnglishDefault("- Environment variables `MOSHI_API_URL`, `MOSHI_RUN_TOKEN`, `MOSHI_RUN_ID`, and `MOSHI_CLI_COMMAND` are already injected into your shell environment — invoke the CLI directly without hardcoding or printing tokens.", "- Shell 已注入 `MOSHI_API_URL`、`MOSHI_RUN_TOKEN`、`MOSHI_RUN_ID` 和 `MOSHI_CLI_COMMAND`。请直接调用 CLI，避免硬编码或打印令牌。"),
        `- Working directory: \`${workPath}\`${readOnly ? " (read-only)" : ""}`,
        this.copyWithEnglishDefault("- CLI examples:", "- CLI 示例："),
        `  - \`${cliBin} status --json\``,
        readOnly
          ? `  - \`${cliBin} worker spawn --read-only --prompt "Inspect module"\` / \`${cliBin} worker wait <workerId>\``
          : `  - \`${cliBin} worker spawn --prompt "Subtask"\` / \`${cliBin} worker wait <workerId>\``,
        `  - \`${cliBin} ask --title "Decision" --question "Which option?" --option "A" --option "B"\``,
        `  - \`${cliBin} verify --json\``,
        `  - \`${cliBin} finding add --severity high --title "Issue" --evidence "Details"\``,
        `  - \`${cliBin} browser open <url>\` / \`${cliBin} browser inspect\` / \`${cliBin} browser screenshot\``,
        ...(grant.skillPath ? [this.copyWithEnglishDefault(`- Reference skill: \`${grant.skillPath}\``, `- 参考技能：\`${grant.skillPath}\``)] : []),
      ].join("\n"),
    ].join("\n\n");
  }

  private buildVerifyFailurePrompt(
    verification: RunVerificationRecord,
    retryNumber: number,
    maxRetries: number,
  ): string {
    const failedChecks = verification.checks.filter((check) => check.exitCode !== 0);
    const blocks = failedChecks.map((check) => {
      const output =
        check.output.length > MAX_VERIFY_FEEDBACK_CHARS
          ? `... [truncated]\n${check.output.slice(-MAX_VERIFY_FEEDBACK_CHARS)}`
          : check.output;
      return [
        this.copyWithEnglishDefault(`Command: \`${check.command}\``, `命令：\`${check.command}\``),
        this.copyWithEnglishDefault(`Exit Code: ${check.exitCode}`, `退出码：${check.exitCode}`),
        this.copyWithEnglishDefault("Output:", "输出："),
        "```",
        output || this.copyWithEnglishDefault("(no output)", "（无输出）"),
        "```",
      ].join("\n");
    });

    return [
      this.copyWithEnglishDefault(`Independent verification failed (repair attempt ${retryNumber}/${maxRetries}).`, `独立验证失败（第 ${retryNumber}/${maxRetries} 次修复）。`),
      this.copyWithEnglishDefault("Fix the root cause in this same workspace and ensure the verification command(s) pass.", "请在当前工作区修复根因，并确保验证命令通过。"),
      ...blocks,
    ].join("\n\n");
  }

  private buildCrossReviewRepairPrompt(
    review: RunCrossReviewRecord,
    retryNumber: number,
    maxRetries: number,
  ): string {
    return [
      this.copyWithEnglishDefault(`Cross-model read-only reviewer (${review.backend}) requested changes (review retry ${retryNumber}/${maxRetries}).`, `只读交叉审核员（${review.backend}）要求修改（第 ${retryNumber}/${maxRetries} 次重试）。`),
      this.copyWithEnglishDefault("Please address every valid finding below; independent verification will be re-run automatically.", "请处理下列有效问题。系统会重新运行独立验证。"),
      this.copyWithEnglishDefault(`Reviewer Findings:\n${review.findings}`, `审核问题：\n${review.findings}`),
    ].join("\n\n");
  }

  private buildDefaultPrBody(run: AutopilotRun): string {
    const lines: string[] = [
      this.copyWithEnglishDefault("## Summary", "## 摘要"),
      run.summary || run.goal,
    ];
    if (run.lastVerification) {
      lines.push(
        "",
        this.copyWithEnglishDefault("## Verification", "## 验证"),
        `- Status: ${run.lastVerification.passed ? "Passed" : "Failed"} (attempt ${run.lastVerification.attempt})`,
        ...run.lastVerification.checks.map(
          (check) => `- \`${check.command}\` -> exit ${check.exitCode} (${check.durationMs}ms)`,
        ),
      );
    }
    if (run.lastCrossReview) {
      lines.push(
        "",
        this.copyWithEnglishDefault("## Cross-Model Review", "## 交叉审核"),
        `- Reviewer: \`${run.lastCrossReview.backend}\` — **${run.lastCrossReview.verdict}**`,
        `- Findings: ${run.lastCrossReview.findings}`,
      );
    }
    return lines.join("\n");
  }

  private failRun(runId: string, failure: string, releaseDirectLock = true): void {
    const run = this.deps.store.getRun(runId);
    if (!run) return;
    const updated = this.deps.store.updateRun(runId, {
      state: "failed",
      failure,
      unread: true,
      finishedAt: this.isoNow(),
      updatedAt: this.isoNow(),
    });
    if (releaseDirectLock && run.worktree?.mode === "direct_lock") {
      void Promise.resolve(this.deps.worktrees.releaseLock?.(run.projectId, run.id)).then(() => {
        this.wakeLockBackoffRuns(run.projectId);
      });
    }
    this.recordEvent(runId, "error", this.copyWithEnglishDefault("Run failed", "任务失败"), failure);
    this.emitChanged([runId], "run_failed");
    this.deps.notifier?.notify({
      kind: "failed",
      runId,
      title: updated.title,
      body: failure,
    });
  }

  private rejectRunWaiters(runId: string, error: Error): void {
    for (const [id, waiter] of this.pendingApprovals) {
      if (waiter.runId === runId) {
        this.pendingApprovals.delete(id);
        waiter.reject(error);
      }
    }
    for (const [id, waiter] of this.pendingDecisions) {
      if (waiter.runId === runId) {
        this.pendingDecisions.delete(id);
        waiter.reject(error);
      }
    }
  }

  private resolveLocation(project: AutopilotProject): AgentLocation {
    if (project.location.kind === "local") {
      return { kind: "local" };
    }
    const host = this.deps.hosts?.get(project.location.hostId);
    if (!host) {
      throw new Error(`SSH host not found: ${project.location.hostId}`);
    }
    return { kind: "ssh", host };
  }

  private requireRun(runId: string): AutopilotRun {
    const run = this.deps.store.getRun(runId);
    if (!run) {
      throw new Error(`Autopilot run not found: ${runId}`);
    }
    return run;
  }

  private requireProject(projectId: string): AutopilotProject {
    const project = this.deps.store.getProject(projectId);
    if (!project) {
      throw new Error(`Autopilot project not found: ${projectId}`);
    }
    return project;
  }

  private recordAgentEvent(runId: string, event: AgentEvent): void {
    const kind: AutopilotTimelineEvent["kind"] =
      event.type === "error"
        ? "error"
        : event.type === "approval_requested"
          ? "approval"
          : event.type === "question"
            ? "decision"
            : "tool";
    this.recordEvent(
      runId,
      kind,
      event.title || event.type,
      event.detail,
    );
  }

  private recordEvent(
    runId: string,
    kind: AutopilotTimelineEvent["kind"],
    title: string,
    detail?: string,
  ): void {
    this.deps.store.appendEvent({
      id: randomUUID(),
      runId,
      at: this.isoNow(),
      kind,
      title,
      ...(detail ? { detail } : {}),
    });
  }

  private emitChanged(runIds: string[] | undefined, reason: string): void {
    this.deps.notifier?.onChanged?.({
      ...(runIds ? { runIds } : {}),
      reason,
    });
  }
}

/** Formats draft inline diff comments into a structured file+line repair prompt. */
export function formatInlineCommentsPrompt(comments: readonly InlineReviewComment[]): string {
  const grouped = new Map<string, InlineReviewComment[]>();
  const sorted = [...comments].sort((a, b) =>
    a.filePath !== b.filePath ? a.filePath.localeCompare(b.filePath) : a.line - b.line,
  );
  for (const comment of sorted) {
    const list = grouped.get(comment.filePath) ?? [];
    list.push(comment);
    grouped.set(comment.filePath, list);
  }

  const lines: string[] = [
    "Please address the following inline code review comments on the current diff:",
  ];
  for (const [filePath, fileComments] of grouped) {
    lines.push("", `### \`${filePath}\``);
    for (const comment of fileComments) {
      lines.push(`- Line ${comment.line} (${comment.side}): ${comment.body}`);
    }
  }
  lines.push(
    "",
    "Apply all requested changes cleanly. Independent verification will run automatically after your turn.",
  );
  return lines.join("\n");
}
