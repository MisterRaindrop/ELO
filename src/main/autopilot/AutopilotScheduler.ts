import { createHash } from "node:crypto";
import type {
  AutopilotLoop,
  AutopilotProject,
  CreateRunInput,
  ForgeFailedCheck,
  ForgeInstanceConfig,
  ForgeIssue,
  ForgePullRequest,
  WatcherSource,
} from "../../shared/autopilot-contracts";
import type { ForgeService } from "./ForgeProvider";

type MaybePromise<T> = T | Promise<T>;

export interface ShellCheckResult {
  exitCode: number;
  output?: string;
  stdout?: string;
  stderr?: string;
}

export interface MarkLoopTriggeredUpdate {
  triggeredAt?: string;
  fingerprint?: string;
  error?: string | null;
}

export interface AutopilotSchedulerDeps {
  listLoops: () => MaybePromise<AutopilotLoop[]>;
  getProject: (projectId: string) => MaybePromise<AutopilotProject | undefined>;
  getForge: (forgeId: string) => MaybePromise<ForgeInstanceConfig | undefined>;
  getForgeToken: (forgeId: string) => MaybePromise<string | undefined>;
  hasActiveLoopRun: (loopId: string) => MaybePromise<boolean>;
  hasRecentFingerprint: (loopId: string, fingerprint: string) => MaybePromise<boolean>;
  markLoopTriggered: (loopId: string, update: MarkLoopTriggeredUpdate) => MaybePromise<void>;
  enqueueRun: (input: CreateRunInput) => MaybePromise<{ id: string } | void>;
  runShellCheck: (project: AutopilotProject, command: string) => MaybePromise<ShellCheckResult>;
  forge: Pick<ForgeService, "listPullRequests" | "listFailedChecks" | "listIssues">;
  now?: () => Date;
  /** Optional persisted finish timestamp for continuous cooldown across daemon restarts. */
  getLastLoopRunFinishedAt?: (loopId: string) => MaybePromise<string | undefined>;
  /** Scheduler polling interval in milliseconds (default: 30_000). */
  tickIntervalMs?: number;
}

export interface SchedulerTickResult {
  evaluatedLoops: number;
  triggeredRunIds: string[];
  errors: Array<{ loopId: string; message: string }>;
}

export interface SchedulerRunNowResult {
  ok: boolean;
  loopId: string;
  triggeredRunIds: string[];
  checked: boolean;
  error?: string;
}

const DEFAULT_TICK_INTERVAL_MS = 30_000;
const MAX_GOAL_EXCERPT_CHARS = 3_000;

/** Computes a deterministic fingerprint for a failing command watcher probe. */
export function computeCommandFailureFingerprint(
  command: string,
  exitCode: number,
  output: string,
): string {
  const normalizedOutput = output.replace(/\r\n/gu, "\n").trim();
  const digest = createHash("sha256")
    .update(`${command}\0${exitCode}\0${normalizedOutput}`)
    .digest("hex")
    .slice(0, 16);
  return `cmd:${exitCode}:${digest}`;
}

export function parseDailyTime(value: string): { hour: number; minute: number } | undefined {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/u.exec(value);
  if (!match) return undefined;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function validateTiming(loop: AutopilotLoop): ReturnType<typeof parseDailyTime> {
  if (!Number.isSafeInteger(loop.intervalMinutes) || loop.intervalMinutes < 1) {
    throw new Error(`Invalid intervalMinutes "${loop.intervalMinutes}" (expected a whole number of at least 1)`);
  }
  if (loop.triggerKind !== "schedule" || loop.dailyTime === undefined || loop.dailyTime === "") return;
  const parsed = parseDailyTime(loop.dailyTime);
  if (!parsed) {
    throw new Error(`Invalid dailyTime "${loop.dailyTime}" (expected HH:MM, 00:00–23:59)`);
  }
  return parsed;
}

function parseIsoMs(iso?: string): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

const MINUTE_MS = 60_000;

function truncateExcerpt(text: string, maxChars = MAX_GOAL_EXCERPT_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `...[truncated]\n${trimmed.slice(-maxChars)}`;
}

export class AutopilotScheduler {
  private readonly deps: AutopilotSchedulerDeps;
  private readonly tickIntervalMs: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;
  /** Tracks loops observed as active so continuous cooldown starts when the run finishes. */
  private readonly observedActiveLoops = new Set<string>();
  private readonly observedFinishedAt = new Map<string, number>();
  /** Tracks last watcher poll time so watcher probes respect `intervalMinutes`. */
  private readonly lastPolledAt = new Map<string, number>();
  /** Per-loop in-flight lock guarding concurrent evaluation across `tick()` and `runNow()`. */
  private readonly inFlightLoops = new Set<string>();

  constructor(deps: AutopilotSchedulerDeps) {
    this.deps = deps;
    this.tickIntervalMs = Math.max(250, deps.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS);
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  isRunning(): boolean {
    return this.timer !== undefined;
  }

  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickIntervalMs);
    if (typeof this.timer.unref === "function") {
      this.timer.unref();
    }
  }

  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async tick(): Promise<SchedulerTickResult> {
    if (this.ticking) {
      return { evaluatedLoops: 0, triggeredRunIds: [], errors: [] };
    }
    this.ticking = true;
    const result: SchedulerTickResult = {
      evaluatedLoops: 0,
      triggeredRunIds: [],
      errors: [],
    };

    try {
      const loops = await this.deps.listLoops();
      const now = this.now();

      for (const loop of loops) {
        if (!loop.enabled) continue;
        if (this.inFlightLoops.has(loop.id)) continue;
        this.inFlightLoops.add(loop.id);
        result.evaluatedLoops += 1;
        try {
          const runIds = await this.evaluateLoop(loop, now, false);
          result.triggeredRunIds.push(...runIds);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          result.errors.push({ loopId: loop.id, message });
          await this.safeMarkLoopTriggered(loop.id, { error: message });
        } finally {
          this.inFlightLoops.delete(loop.id);
        }
      }
    } finally {
      this.ticking = false;
    }

    return result;
  }

  async runNow(loopId: string): Promise<SchedulerRunNowResult> {
    if (this.inFlightLoops.has(loopId)) {
      return {
        ok: true,
        loopId,
        triggeredRunIds: [],
        checked: false,
      };
    }

    this.inFlightLoops.add(loopId);
    try {
      const loops = await this.deps.listLoops();
      const loop = loops.find((item) => item.id === loopId);
      if (!loop) {
        return {
          ok: false,
          loopId,
          triggeredRunIds: [],
          checked: false,
          error: `Loop not found: ${loopId}`,
        };
      }

      const now = this.now();
      const runIds = await this.evaluateLoop(loop, now, true);
      return {
        ok: true,
        loopId,
        triggeredRunIds: runIds,
        checked: true,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.safeMarkLoopTriggered(loopId, { error: message });
      return {
        ok: false,
        loopId,
        triggeredRunIds: [],
        checked: true,
        error: message,
      };
    } finally {
      this.inFlightLoops.delete(loopId);
    }
  }

  private async evaluateLoop(loop: AutopilotLoop, now: Date, forceNow: boolean): Promise<string[]> {
    // Validate before the first run, manual runs and watcher probes, even without a previous trigger.
    const dailyTime = validateTiming(loop);
    const project = await this.deps.getProject(loop.projectId);
    if (!project) {
      throw new Error(`Project not found: ${loop.projectId}`);
    }

    if (loop.triggerKind === "schedule") {
      return this.evaluateScheduleLoop(loop, project, now, forceNow, dailyTime);
    }
    if (loop.triggerKind === "continuous") {
      return this.evaluateContinuousLoop(loop, project, now, forceNow);
    }
    return this.evaluateWatcherLoop(loop, project, now, forceNow);
  }

  private async evaluateScheduleLoop(
    loop: AutopilotLoop,
    project: AutopilotProject,
    now: Date,
    forceNow: boolean,
    dailyTime: ReturnType<typeof parseDailyTime>,
  ): Promise<string[]> {
    if (!forceNow) {
      const active = await this.deps.hasActiveLoopRun(loop.id);
      if (active) return [];
      if (!this.isScheduleDue(loop, now, dailyTime)) return [];
    }

    const currentLoop = await this.latestRunnableLoop(loop, project, now, forceNow);
    if (!currentLoop) return [];

    const nowIso = now.toISOString();
    const runId = await this.dispatchRun({
      projectId: currentLoop.projectId,
      loopId: currentLoop.id,
      title: currentLoop.name,
      goal: currentLoop.prompt,
      kind: currentLoop.runKind,
      trigger: forceNow ? "manual" : "schedule",
      readOnly: currentLoop.readOnly,
      backend: currentLoop.backend,
      model: currentLoop.model,
      effort: currentLoop.effort,
      verifyCommands: currentLoop.verifyCommands,
      crossReviewEnabled: currentLoop.crossReviewEnabled,
    });
    await this.deps.markLoopTriggered(currentLoop.id, { triggeredAt: nowIso, error: null });
    return [runId];
  }

  private isScheduleDue(loop: AutopilotLoop, now: Date, dailyTime: ReturnType<typeof parseDailyTime>): boolean {
    const nowMs = now.getTime();
    const lastTriggeredMs = parseIsoMs(loop.lastTriggeredAt);

    if (dailyTime) {
      const scheduledTodayMs = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        dailyTime.hour,
        dailyTime.minute,
        0,
        0,
      ).getTime();
      if (nowMs < scheduledTodayMs) return false;
      if (lastTriggeredMs !== undefined && lastTriggeredMs >= scheduledTodayMs) return false;
      return true;
    }

    if (lastTriggeredMs === undefined) return true;
    return nowMs - lastTriggeredMs >= loop.intervalMinutes * MINUTE_MS;
  }

  private async evaluateContinuousLoop(
    loop: AutopilotLoop,
    project: AutopilotProject,
    now: Date,
    forceNow: boolean,
  ): Promise<string[]> {
    const nowMs = now.getTime();
    const active = await this.deps.hasActiveLoopRun(loop.id);

    if (active) {
      this.observedActiveLoops.add(loop.id);
      // Continuous loops NEVER overlap two active runs for the same loop.
      return [];
    }

    if (this.observedActiveLoops.has(loop.id)) {
      this.observedActiveLoops.delete(loop.id);
      this.observedFinishedAt.set(loop.id, nowMs);
    }

    if (!forceNow) {
      const persistedFinishMs = this.deps.getLastLoopRunFinishedAt
        ? parseIsoMs(await this.deps.getLastLoopRunFinishedAt(loop.id))
        : undefined;
      const observedFinishMs = this.observedFinishedAt.get(loop.id);
      const lastTriggeredMs = parseIsoMs(loop.lastTriggeredAt);

      const cooldownStartMs = Math.max(
        persistedFinishMs ?? 0,
        observedFinishMs ?? 0,
        lastTriggeredMs ?? 0,
      );
      if (cooldownStartMs > 0 && nowMs - cooldownStartMs < loop.intervalMinutes * MINUTE_MS) {
        return [];
      }
    }

    const currentLoop = await this.latestRunnableLoop(loop, project, now, forceNow);
    if (!currentLoop) return [];

    const nowIso = now.toISOString();
    const runId = await this.dispatchRun({
      projectId: currentLoop.projectId,
      loopId: currentLoop.id,
      title: currentLoop.name,
      goal: currentLoop.prompt,
      kind: currentLoop.runKind,
      trigger: forceNow ? "manual" : "continuous",
      readOnly: currentLoop.readOnly,
      backend: currentLoop.backend,
      model: currentLoop.model,
      effort: currentLoop.effort,
      verifyCommands: currentLoop.verifyCommands,
      crossReviewEnabled: currentLoop.crossReviewEnabled,
    });
    this.observedActiveLoops.add(currentLoop.id);
    await this.deps.markLoopTriggered(currentLoop.id, { triggeredAt: nowIso, error: null });
    return [runId];
  }

  private async evaluateWatcherLoop(
    loop: AutopilotLoop,
    project: AutopilotProject,
    now: Date,
    forceNow: boolean,
  ): Promise<string[]> {
    const watcher = loop.watcher;
    if (!watcher) {
      throw new Error(`Watcher loop "${loop.name}" is missing a watcher configuration`);
    }

    const nowMs = now.getTime();
    if (!forceNow) {
      const lastPoll = this.lastPolledAt.get(loop.id);
      if (lastPoll !== undefined && nowMs - lastPoll < loop.intervalMinutes * MINUTE_MS) {
        return [];
      }
    }
    this.lastPolledAt.set(loop.id, nowMs);

    if (watcher.kind === "command") {
      return this.pollCommandWatcher(loop, project, watcher, now, forceNow);
    }
    return this.pollForgeWatcher(loop, project, watcher, now, forceNow);
  }

  /** Re-reads the loop & project after async work so disabling, tightening, re-targeting, or postponing drops stale dispatches. */
  private async latestRunnableLoop(
    snapshot: AutopilotLoop,
    projectSnapshot: AutopilotProject,
    now: Date,
    forceNow: boolean,
  ): Promise<AutopilotLoop | undefined> {
    const loops = await this.deps.listLoops();
    const current = loops.find((item) => item.id === snapshot.id);
    if (!current) return undefined;
    if (!forceNow && !current.enabled) return undefined;
    if (current.projectId !== snapshot.projectId) return undefined;
    if (current.triggerKind !== snapshot.triggerKind) return undefined;
    if (current.readOnly !== snapshot.readOnly) return undefined;
    if (current.prompt !== snapshot.prompt) return undefined;
    if (JSON.stringify(current.watcher ?? null) !== JSON.stringify(snapshot.watcher ?? null)) return undefined;
    const dailyTime = validateTiming(current);
    if (!forceNow && (current.intervalMinutes !== snapshot.intervalMinutes || current.dailyTime !== snapshot.dailyTime)) {
      if (current.triggerKind === "schedule" && !this.isScheduleDue(current, now, dailyTime)) return undefined;
      if (current.triggerKind === "continuous") {
        const persistedFinishMs = this.deps.getLastLoopRunFinishedAt
          ? parseIsoMs(await this.deps.getLastLoopRunFinishedAt(current.id))
          : undefined;
        const lastTriggeredMs = parseIsoMs(current.lastTriggeredAt) ?? 0;
        const observedFinishMs = this.observedFinishedAt.get(current.id) ?? 0;
        const cooldownStartMs = Math.max(persistedFinishMs ?? 0, lastTriggeredMs, observedFinishMs);
        if (cooldownStartMs > 0 && now.getTime() - cooldownStartMs < current.intervalMinutes * MINUTE_MS) return undefined;
      }
    }
    const currentProject = await this.deps.getProject(current.projectId);
    if (!currentProject) return undefined;
    if (
      JSON.stringify(currentProject.location) !== JSON.stringify(projectSnapshot.location) ||
      currentProject.path !== projectSnapshot.path ||
      JSON.stringify(currentProject.forge ?? null) !== JSON.stringify(projectSnapshot.forge ?? null)
    ) {
      return undefined;
    }
    return current;
  }

  private async pollCommandWatcher(
    loop: AutopilotLoop,
    project: AutopilotProject,
    watcher: Extract<WatcherSource, { kind: "command" }>,
    now: Date,
    forceNow: boolean,
  ): Promise<string[]> {
    if (!forceNow && (await this.deps.hasActiveLoopRun(loop.id))) {
      return [];
    }

    const check = await this.deps.runShellCheck(project, watcher.command);
    const output =
      check.output ?? [check.stdout, check.stderr].filter((part) => Boolean(part)).join("\n");

    if (check.exitCode === 0) {
      if (loop.lastError) {
        await this.deps.markLoopTriggered(loop.id, { error: null });
      }
      return [];
    }

    const fingerprint = computeCommandFailureFingerprint(watcher.command, check.exitCode, output);
    if (await this.isDuplicateFingerprint(loop, fingerprint)) {
      return [];
    }

    const currentLoop = await this.latestRunnableLoop(loop, project, now, forceNow);
    if (!currentLoop) {
      return [];
    }

    const nowIso = now.toISOString();
    const goal = [
      currentLoop.prompt,
      "",
      `Watcher command failed with exit code ${check.exitCode}:`,
      `Command: ${watcher.command}`,
      output.trim() ? `Output:\n${truncateExcerpt(output)}` : "(no output)",
    ].join("\n");

    const runId = await this.dispatchRun({
      projectId: currentLoop.projectId,
      loopId: currentLoop.id,
      title: `${currentLoop.name}: command failed (exit ${check.exitCode})`,
      goal,
      kind: currentLoop.runKind,
      trigger: "watcher",
      readOnly: currentLoop.readOnly,
      backend: currentLoop.backend,
      model: currentLoop.model,
      effort: currentLoop.effort,
      verifyCommands: currentLoop.verifyCommands,
      crossReviewEnabled: currentLoop.crossReviewEnabled,
      fingerprint,
    });
    await this.deps.markLoopTriggered(currentLoop.id, {
      triggeredAt: nowIso,
      fingerprint,
      error: null,
    });
    return [runId];
  }

  private async pollForgeWatcher(
    loop: AutopilotLoop,
    project: AutopilotProject,
    watcher: Exclude<WatcherSource, { kind: "command" }>,
    now: Date,
    forceNow: boolean,
  ): Promise<string[]> {
    if (!project.forge) {
      throw new Error(`Project "${project.name}" has no Git forge binding configured`);
    }
    const forge = await this.deps.getForge(project.forge.forgeId);
    if (!forge) {
      throw new Error(`Forge instance not found: ${project.forge.forgeId}`);
    }
    const token = await this.deps.getForgeToken(forge.id);
    const repoPath = project.forge.repoPath;
    const nowIso = now.toISOString();

    if (watcher.kind === "forge_prs") {
      const prs = await this.deps.forge.listPullRequests(forge, repoPath, {
        token,
        state: "open",
        onlyUnreviewed: watcher.onlyUnreviewed,
      });
      const currentLoop = await this.latestRunnableLoop(loop, project, now, forceNow);
      if (!currentLoop) return [];
      return this.triggerForForgePrs(currentLoop, project, prs, now, nowIso, forceNow);
    }

    if (watcher.kind === "forge_ci_failed") {
      const checks = await this.deps.forge.listFailedChecks(forge, repoPath, {
        token,
        branch: watcher.branch,
      });
      const currentLoop = await this.latestRunnableLoop(loop, project, now, forceNow);
      if (!currentLoop) return [];
      return this.triggerForFailedChecks(currentLoop, project, checks, now, nowIso, forceNow);
    }

    const issues = await this.deps.forge.listIssues(forge, repoPath, {
      token,
      state: "open",
      labels: watcher.labels,
    });
    const currentLoop = await this.latestRunnableLoop(loop, project, now, forceNow);
    if (!currentLoop) return [];
    return this.triggerForForgeIssues(currentLoop, project, issues, now, nowIso, forceNow);
  }

  private async triggerForForgePrs(
    loop: AutopilotLoop,
    project: AutopilotProject,
    prs: ForgePullRequest[],
    now: Date,
    nowIso: string,
    forceNow: boolean,
  ): Promise<string[]> {
    const runIds: string[] = [];
    const seenThisTick = new Set<string>();
    let lastFingerprint: string | undefined;

    for (const pr of prs) {
      if (pr.state !== "open") continue;
      const fingerprint = `${pr.number}:${pr.headSha}`;
      if (seenThisTick.has(fingerprint) || (await this.isDuplicateFingerprint(loop, fingerprint))) {
        continue;
      }
      const freshLoop = await this.latestRunnableLoop(loop, project, now, forceNow);
      if (!freshLoop) break;
      seenThisTick.add(fingerprint);

      const goal = [
        freshLoop.prompt,
        "",
        `PR/MR #${pr.number}: ${pr.title}`,
        `URL: ${pr.url}`,
        `Author: ${pr.author}`,
        `Branches: ${pr.sourceBranch} -> ${pr.targetBranch} (HEAD ${pr.headSha})`,
      ].join("\n");

      const runId = await this.dispatchRun({
        projectId: freshLoop.projectId,
        loopId: freshLoop.id,
        title: `${freshLoop.name}: #${pr.number} ${pr.title}`,
        goal,
        kind: freshLoop.runKind,
        trigger: "watcher",
        readOnly: freshLoop.readOnly,
        backend: freshLoop.backend,
        model: freshLoop.model,
        effort: freshLoop.effort,
        verifyCommands: freshLoop.verifyCommands,
        crossReviewEnabled: freshLoop.crossReviewEnabled,
        fingerprint,
      });
      runIds.push(runId);
      lastFingerprint = fingerprint;
    }

    if (runIds.length > 0) {
      await this.deps.markLoopTriggered(loop.id, {
        triggeredAt: nowIso,
        fingerprint: lastFingerprint,
        error: null,
      });
    } else if (loop.lastError) {
      await this.deps.markLoopTriggered(loop.id, { error: null });
    }
    return runIds;
  }

  private async triggerForFailedChecks(
    loop: AutopilotLoop,
    project: AutopilotProject,
    checks: ForgeFailedCheck[],
    now: Date,
    nowIso: string,
    forceNow: boolean,
  ): Promise<string[]> {
    const runIds: string[] = [];
    const seenThisTick = new Set<string>();
    let lastFingerprint: string | undefined;

    for (const check of checks) {
      const fingerprint = `${check.id}:${check.commitSha ?? ""}`;
      if (seenThisTick.has(fingerprint) || (await this.isDuplicateFingerprint(loop, fingerprint))) {
        continue;
      }
      const freshLoop = await this.latestRunnableLoop(loop, project, now, forceNow);
      if (!freshLoop) break;
      seenThisTick.add(fingerprint);

      const goalLines = [
        freshLoop.prompt,
        "",
        `Failed CI Check: ${check.name} (status: ${check.status})`,
      ];
      if (check.branch) goalLines.push(`Branch: ${check.branch}`);
      if (check.commitSha) goalLines.push(`Commit: ${check.commitSha}`);
      if (check.url) goalLines.push(`URL: ${check.url}`);
      if (check.logExcerpt) {
        goalLines.push("", "Failed Log Excerpt:", truncateExcerpt(check.logExcerpt));
      }

      const runId = await this.dispatchRun({
        projectId: freshLoop.projectId,
        loopId: freshLoop.id,
        title: `${freshLoop.name}: CI failed (${check.name})`,
        goal: goalLines.join("\n"),
        kind: freshLoop.runKind,
        trigger: "watcher",
        readOnly: freshLoop.readOnly,
        backend: freshLoop.backend,
        model: freshLoop.model,
        effort: freshLoop.effort,
        verifyCommands: freshLoop.verifyCommands,
        crossReviewEnabled: freshLoop.crossReviewEnabled,
        fingerprint,
      });
      runIds.push(runId);
      lastFingerprint = fingerprint;
    }

    if (runIds.length > 0) {
      await this.deps.markLoopTriggered(loop.id, {
        triggeredAt: nowIso,
        fingerprint: lastFingerprint,
        error: null,
      });
    } else if (loop.lastError) {
      await this.deps.markLoopTriggered(loop.id, { error: null });
    }
    return runIds;
  }

  private async triggerForForgeIssues(
    loop: AutopilotLoop,
    project: AutopilotProject,
    issues: ForgeIssue[],
    now: Date,
    nowIso: string,
    forceNow: boolean,
  ): Promise<string[]> {
    const runIds: string[] = [];
    const seenThisTick = new Set<string>();
    let lastFingerprint: string | undefined;

    for (const issue of issues) {
      const fingerprint = `${issue.number}:${issue.updatedAt}`;
      if (seenThisTick.has(fingerprint) || (await this.isDuplicateFingerprint(loop, fingerprint))) {
        continue;
      }
      const freshLoop = await this.latestRunnableLoop(loop, project, now, forceNow);
      if (!freshLoop) break;
      seenThisTick.add(fingerprint);

      const goalLines = [
        freshLoop.prompt,
        "",
        `Issue #${issue.number}: ${issue.title}`,
        `URL: ${issue.url}`,
      ];
      if (issue.labels.length > 0) {
        goalLines.push(`Labels: ${issue.labels.join(", ")}`);
      }
      if (issue.body.trim()) {
        goalLines.push("", "Description:", truncateExcerpt(issue.body));
      }

      const runId = await this.dispatchRun({
        projectId: freshLoop.projectId,
        loopId: freshLoop.id,
        title: `${freshLoop.name}: Issue #${issue.number} ${issue.title}`,
        goal: goalLines.join("\n"),
        kind: freshLoop.runKind,
        trigger: "watcher",
        readOnly: freshLoop.readOnly,
        backend: freshLoop.backend,
        model: freshLoop.model,
        effort: freshLoop.effort,
        verifyCommands: freshLoop.verifyCommands,
        crossReviewEnabled: freshLoop.crossReviewEnabled,
        fingerprint,
      });
      runIds.push(runId);
      lastFingerprint = fingerprint;
    }

    if (runIds.length > 0) {
      await this.deps.markLoopTriggered(loop.id, {
        triggeredAt: nowIso,
        fingerprint: lastFingerprint,
        error: null,
      });
    } else if (loop.lastError) {
      await this.deps.markLoopTriggered(loop.id, { error: null });
    }
    return runIds;
  }

  private async isDuplicateFingerprint(loop: AutopilotLoop, fingerprint: string): Promise<boolean> {
    if (loop.lastFingerprint && loop.lastFingerprint === fingerprint) {
      return true;
    }
    return Boolean(await this.deps.hasRecentFingerprint(loop.id, fingerprint));
  }

  private async dispatchRun(input: CreateRunInput): Promise<string> {
    const created = await this.deps.enqueueRun(input);
    return created && typeof created === "object" && "id" in created ? created.id : "enqueued";
  }

  private async safeMarkLoopTriggered(loopId: string, update: MarkLoopTriggeredUpdate): Promise<void> {
    try {
      await this.deps.markLoopTriggered(loopId, update);
    } catch {
      // Ignore secondary errors while recording loop failure state.
    }
  }
}
