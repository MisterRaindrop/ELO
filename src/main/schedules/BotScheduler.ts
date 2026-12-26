import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BotRepository } from "../bots/BotRepository";
import { evaluatePreflight, inspectGitWorkspaceState, type GitWorkspaceState } from "../bots/runtime/preflight-runner";
import { BotRuntimeSwitchKey, type BotRuntimeSwitches } from "../bots/runtime/runtime-switches";
import type { ScheduleRunOutcome } from "../bots/runtime/schedule-breaker-store";
import type { WaitEngine } from "../bots/runtime/wait-engine";
import type { BotSupervisor } from "../executions/BotSupervisor";
import type { ExecutionStore } from "../executions/ExecutionStore";
import { conversationIsReadOnly } from "../executions/read-only";
import { coreHostId, terminalExecutionStates } from "../../shared/execution-contracts";
import type { BotScheduleRunRecord } from "../../shared/bot-contracts";
import { BotScheduleStore } from "./BotScheduleStore";

const execFileAsync = promisify(execFile);

export class SchedulePreflightError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "SchedulePreflightError";
  }
}

function preflightReason(code: string): string {
  switch (code) {
    case "WORKSPACE_WRITER_BUSY": return "工作区存在 Git 锁文件或活跃写入进程（WORKSPACE_WRITER_BUSY）";
    case "WORKSPACE_MID_REBASE": return "工作区处于未完成的 rebase / merge / cherry-pick 中间态（WORKSPACE_MID_REBASE）";
    case "WORKSPACE_DIVERGED": return "工作区有未提交改动或已与上游分叉，已保留现场避免覆盖（WORKSPACE_DIVERGED）";
    default: return `工作区预检失败（${code}）`;
  }
}

async function resetCleanCheckout(cwd: string, oid: string): Promise<void> {
  await execFileAsync("git", ["reset", "--hard", oid], { cwd, timeout: 30_000, encoding: "utf8", windowsHide: true });
}

type ScheduleSupervisor = Pick<BotSupervisor, "createExecutions"> & Partial<Pick<BotSupervisor, "pausedAll">> & {
  createWorkspaceExecutions?(
    input: Parameters<BotSupervisor["createWorkspaceExecutions"]>[0] & { sessionId?: string },
  ): ReturnType<BotSupervisor["createWorkspaceExecutions"]>;
};

type Exclusion = Extract<ScheduleRunOutcome, { kind: "excluded" }>["reason"];

// Dispatch can throw a typed error. Completed executions retain only the failure text.
function excludedFailure(error: unknown): Exclusion | undefined {
  if (error instanceof Error && error.name === "AgentUsageLimitError") return "usage_limited";
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    const reason = excludedText(error.code);
    if (reason) return reason;
  }
  return excludedText(error instanceof Error ? error.message : String(error));
}

function excludedText(text: string): Exclusion | undefined {
  if (/\b(?:(?:usage|rate)[ _-]limit(?:ed)?|quota exceeded)\b|用量(?:已达)?上限|额度已用尽/iu.test(text)) return "usage_limited";
  if (/\b(?:workspace_)?writer_busy\b|Checkout .+ is held by turn /iu.test(text)) return "writer_busy";
  if (/\bpaused_?all\b|resume all bots first|all bots are paused|请先恢复(?:全部|所有) Bot|全部 Bot 已暂停/iu.test(text)) return "paused_all";
  if (/^restart(?:ed)?$|\b(?:daemon|process|app|moshi|tmux)[ _]restart(?:ed)?\b|(?:进程|应用|Moshi|tmux)\s*(?:可能)?重启/iu.test(text)) return "restart";
  if (/\b(?:ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED)\b/iu.test(text) ||
    /(?:network|host|remote)(?: is| stayed)?[ _]unreachable|(?:网络|主机)(?:长时间|暂时)?(?:不可达|无法连接|连不上)/iu.test(text)) return "network_unreachable";
}

/** Durable timer that dispatches due schedules as chat executions. */
export class BotScheduler {
  private readonly listeners = new Set<(conversationId: string) => void>();
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private recovered = false;
  private readonly deferred = new Map<string, Map<string, BotScheduleRunRecord>>();
  private readonly ready = new Set<BotScheduleRunRecord>();

  constructor(
    private readonly store: BotScheduleStore,
    private readonly bots: BotRepository,
    private readonly supervisor: ScheduleSupervisor,
    private readonly now: () => Date = () => new Date(),
    private readonly executions?: Pick<ExecutionStore, "get">,
    private readonly upkeep?: { start(): void; stop(): Promise<void>; tick(): Promise<void> },
    private readonly runtime?: {
      probing?: (hostId: string) => boolean;
      switches?: Pick<BotRuntimeSwitches, "isEnabled">;
      waitEngine?: Pick<WaitEngine, "hasArmedWaitsForScheduleRun">;
      inspectWorkspace?: (cwd: string) => Promise<GitWorkspaceState>;
      resetClean?: (cwd: string, oid: string) => Promise<void>;
    },
  ) {}

  /** A run receipt changed in this conversation and can be read from the store. */
  onChange(listener: (conversationId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    if (this.timer) return;
    this.upkeep?.start();
    this.timer = setInterval(() => this.check(), 30_000);
    this.check();
  }

  private check(): void {
    void this.tick().catch((error: unknown) => console.error("自动推进计划检查失败", error));
  }

  /** Re-read pending receipts and current targets when an initial probe settles. */
  hostReady(hostId: string): void {
    const blocked = this.deferred.get(hostId);
    if (!this.timer || !blocked) return;
    this.deferred.delete(hostId);
    for (const run of blocked.values()) this.ready.add(run);
    if (!this.running) this.check();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.deferred.clear();
    this.ready.clear();
    void this.upkeep?.stop();
  }

  tick(): Promise<void> {
    if (this.running) return this.running;
    this.running = (this.ready.size ? this.resumeReady() : this.runDue()).finally(() => {
      this.running = undefined;
      if (this.ready.size && this.timer) this.check();
    });
    return this.running;
  }

  // Do not rescan all schedules or advance unrelated catch-up intervals per host.
  private async resumeReady(): Promise<void> {
    for (const prior of this.ready) {
      this.ready.delete(prior);
      const run = this.store.run(prior.scheduleId, prior.runKey);
      if (run?.id !== prior.id || run.state !== prior.state || run.attempt !== prior.attempt) continue;
      if (this.canDispatch(run.scheduleId, run.id)) await this.dispatch(run);
    }
  }

  async runNow(id: string): Promise<void> {
    if (this.supervisor.pausedAll) throw new Error("请先恢复全部 Bot，再运行计划。");
    this.recoverInterrupted();
    const schedule = this.store.get(id);
    if (!schedule) throw new Error("自动推进计划不存在");
    const at = this.now();
    const key = `manual:${at.toISOString()}`;
    const run = this.store.breakerTransaction(() => {
      if (schedule.breakerState === "half_open" && this.store.activeProbeId(id)) return;
      if (!this.store.claim(id, key, at, at.toISOString(), "manual")) return;
      if (schedule.breakerState === "open") this.store.resetBreaker(id);
      return this.store.run(id, key);
    });
    if (run) await this.dispatch(run);
  }

  private async runDue(): Promise<void> {
    this.recoverInterrupted();
    // A crash can occur between committing a terminal receipt and writing its alert.
    for (const id of this.store.pendingBreakerAlerts()) this.alertBreaker(id);
    this.reconcile();
    for (const pending of this.store.runs({ state: "pending" })) {
      if (this.canDispatch(pending.scheduleId)) await this.dispatch(pending);
    }
    for (const retry of this.store.runs({ dueAt: this.now() })) {
      if (this.canDispatch(retry.scheduleId, retry.id)) await this.dispatch(retry);
    }
    for (const due of this.store.due(this.now())) {
      if (this.supervisor.pausedAll) return;
      if (!this.canDispatch(due.schedule.id)) continue;
      const at = this.now();
      if (!this.store.claim(due.schedule.id, due.runKey, at, due.scheduledAt)) continue;
      const run = this.store.run(due.schedule.id, due.runKey);
      if (!run) continue;
      await this.dispatch(run);
    }
    // Upkeep owns its single-flight guard and durable weekly claims. Its brain calls must not
    // hold this tick open while unrelated schedules and retries become due.
    if (this.supervisor.pausedAll) return;
    void this.upkeep?.tick().catch(() => console.error("每周记忆整理检查失败 / Weekly memory upkeep check failed"));
  }

  private canDispatch(scheduleId: string, retryId?: string): boolean {
    if (this.supervisor.pausedAll) return false;
    // A previous asynchronous dispatch may have removed the schedule or tripped its breaker.
    const schedule = this.store.get(scheduleId);
    if (!schedule) return false;
    if (this.runtime?.switches && !this.runtime.switches.isEnabled(BotRuntimeSwitchKey.ScheduleBreaker)) {
      return true;
    }
    const decision = this.store.breakerStore().shouldDispatch(scheduleId);
    if (!decision.allowed) {
      this.alertBreaker(scheduleId);
      return false;
    }
    if (schedule.breakerState !== "half_open") return true;
    const probeId = this.store.activeProbeId(scheduleId);
    return !probeId || probeId === retryId;
  }

  private alertBreaker(scheduleId: string): void {
    const state = this.store.breakerStore().get(scheduleId);
    if (state.breakerAlertedEpoch >= state.breakerEpoch) return;
    const schedule = this.store.get(scheduleId);
    if (!schedule || !this.bots.getConversation(schedule.conversationId)) return;
    this.store.breakerTransaction((breaker) => {
      const clientMessageId = breaker.claimBreakerAlert(scheduleId);
      if (!clientMessageId) return;
      const summary = state.consecutivePreflightFailures
        ? `连续 ${state.consecutivePreflightFailures} 次预检失败`
        : `连续 ${state.consecutiveRunFailures} 次运行失败`;
      this.bots.appendMessage({
        conversationId: schedule.conversationId,
        sender: "system",
        clientMessageId,
        text: `自动推进“${schedule.name}”${summary}，已触发熔断并暂停自动运行。排查后可手动运行一次，成功后恢复自动运行。\n最近一次失败：${schedule.breakerReason ?? "执行失败"}`,
      });
    });
  }

  private settle(finish: () => BotScheduleRunRecord, cause?: unknown) {
    const result = this.store.breakerTransaction((breaker) => {
      const run = finish();
      let outcome: ScheduleRunOutcome;
      if (run.state === "succeeded") outcome = { kind: "succeeded" };
      else if (run.state === "skipped") {
        // The breaker groups skipped occurrences under misfire. The receipt keeps the cancellation reason.
        outcome = { kind: "excluded", reason: "misfire" };
      } else if (run.state === "failed") {
        if (cause instanceof SchedulePreflightError) {
          outcome = { kind: "preflight_failed", reason: cause.message };
        } else {
          const reason = this.supervisor.pausedAll ? "paused_all" : excludedFailure(cause ?? run.error);
          outcome = reason ? { kind: "excluded", reason } : { kind: "run_failed", reason: run.error };
        }
      } else return { run, open: false }; // retry_wait is still the same run.
      const state = breaker.recordRunOutcome(run.scheduleId, outcome);
      return { run, open: state.breakerState === "open" };
    });
    if (result.open) this.alertBreaker(result.run.scheduleId);
    return result;
  }

  private recoverInterrupted(): void {
    if (this.recovered) return;
    this.recovered = true;
    for (const id of this.store.recoverInterruptedRuns(this.now())) this.emitSchedule(id);
  }

  private async dispatch(pending: BotScheduleRunRecord): Promise<void> {
    if (this.supervisor.pausedAll) return;
    const schedule = this.store.get(pending.scheduleId);
    // A pending occurrence can outlive its grace period while a host is probing.
    // Check the original scheduled time on every entry, including startup replay.
    const at = this.now();
    if (schedule && pending.trigger === "schedule" && pending.attempt === 0
      && this.store.shouldSkip({ schedule, runKey: pending.runKey, scheduledAt: pending.scheduledAt }, at)) {
      this.settle(() => this.store.completeRun(pending.id, "skipped", "错过执行时间且计划策略为跳过", at));
      this.emit(schedule.conversationId);
      return;
    }
    const conversation = schedule && this.bots.getConversation(schedule.conversationId);
    // A tmux session only appears after its host's first scan. Keep the durable
    // receipt pending without consuming an attempt or counting a breaker failure.
    const probing = this.runtime?.probing;
    const blocked = probing && conversation?.linkedTargets.find((target) =>
      target.transport !== "native" && probing(target.hostId));
    if (blocked) {
      let runs = this.deferred.get(blocked.hostId);
      if (!runs) this.deferred.set(blocked.hostId, runs = new Map());
      runs.set(pending.id, pending);
      return;
    }
    const run = this.store.tryStartRun(pending.id, at);
    if (!run) {
      this.emitSchedule(pending.scheduleId);
      return;
    }
    if (!schedule) return;
    this.emit(schedule.conversationId);
    try {
      if (!conversation) throw new Error("关联的 Bot 对话已不存在");
      const resetPolicy = schedule.resetPolicy ?? "conversation";
      if (!conversation.linkedTargets.length && resetPolicy !== "conversation"
        && conversation.workspace?.kind === "project" && conversation.workspace.hostId === coreHostId && conversation.workspace.path) {
        const targetCwd = conversation.workspace.worktree?.path ?? conversation.workspace.path;
        const inspect = this.runtime?.inspectWorkspace ?? inspectGitWorkspaceState;
        const state = await inspect(targetCwd);
        const preflight = evaluatePreflight(state, {
          resetPolicy,
          readOnly: conversationIsReadOnly(conversation),
          resolvedBaseOid: state.upstreamOid ?? state.headOid,
          scheduleId: schedule.id,
          runKey: run.runKey,
        });
        if (!preflight.ok) {
          throw new SchedulePreflightError(preflight.code, preflightReason(preflight.code));
        }
        if (preflight.action === "reset_to_base") {
          const reset = this.runtime?.resetClean ?? resetCleanCheckout;
          await reset(targetCwd, preflight.resolvedBaseOid);
        }
      }
      const sessionId = `schedule-run:${run.id}`;
      const input = {
        conversationId: conversation.id,
        clientMessageId: run.attempt === 1 ? `schedule:${schedule.id}:${run.runKey}` : `schedule:${schedule.id}:${run.runKey}:retry:${run.attempt}`,
        goal: schedule.prompt,
        mode: "chat" as const,
      };
      // Without a linked session the run goes to the conversation's workspace, where Moshi starts the Agent.
      let executions;
      if (conversation.linkedTargets.length) {
        const targets = conversation.linkedTargets.map((target) => target.transport === "native"
          ? { ...target, sessionId: `${target.sessionId}:${sessionId}` }
          : target);
        executions = this.supervisor.createExecutions({ ...input, targets });
      } else if (this.supervisor.createWorkspaceExecutions) executions = await this.supervisor.createWorkspaceExecutions({ ...input, sessionId });
      else throw new Error("请先在这个 Bot 对话里关联至少一个 Agent 会话");
      this.store.dispatchRun(run.id, executions.map((execution) => execution.id), this.now());
    } catch (error) {
      const { run: failed, open } = this.settle(() => this.store.failRun(run.id, error, this.now()), error);
      this.emit(schedule.conversationId);
      if (!open && schedule.notifyOnFailure && this.bots.getConversation(schedule.conversationId)) {
        const retry = failed.state === "retry_wait" && failed.nextAttemptAt
          ? `，将在 ${new Date(failed.nextAttemptAt).toLocaleString()} 重试（第 ${failed.attempt}/${schedule.retryLimit + 1} 次）`
          : "";
        this.bots.appendMessage({
          conversationId: schedule.conversationId,
          sender: "system",
          text: `自动推进“${schedule.name}”未能启动：${error instanceof Error ? error.message : String(error)}${retry}`,
          clientMessageId: `schedule-error:${schedule.id}:${run.runKey}:${run.attempt}`,
        });
      }
      return;
    }
    this.emit(schedule.conversationId);
  }

  private reconcile(): void {
    const executionStore = this.executions;
    if (!executionStore) return;
    for (const run of this.store.runs({ state: "dispatched" })) {
      const executions = run.executionIds.map((id) => executionStore.get(id));
      if (executions.every((execution) => !execution)) {
        this.settle(() => this.store.completeRun(run.id, "failed", "关联的执行记录已不存在", this.now()));
        this.emitSchedule(run.scheduleId);
        continue;
      }
      if (executions.some((execution) => execution && !terminalExecutionStates.includes(execution.state))) continue;
      const cancelled = executions.find((execution) => execution?.state === "cancelled");
      const failed = executions.find((execution) => execution?.state === "failed");
      // Any user-cancelled execution terminates the occurrence so cancelled targets are never auto-re-dispatched.
      if (cancelled) this.settle(() => this.store.completeRun(run.id, "skipped", cancelled.failure ?? "执行已取消", this.now()));
      else if (executions.includes(undefined)) this.settle(() => this.store.failRun(run.id, "部分关联的执行记录已不存在", this.now()));
      else if (failed) this.settle(() => this.store.failRun(run.id, failed.failure ?? "执行失败", this.now()),
        failed.runtime?.unreachableSince ? "network_unreachable" : failed.failure);
      else if (this.runtime?.waitEngine?.hasArmedWaitsForScheduleRun(run.id)) continue;
      else this.settle(() => this.store.completeRun(run.id, "succeeded", undefined, this.now()));
      this.emitSchedule(run.scheduleId);
    }
  }

  private emitSchedule(scheduleId: string): void {
    const schedule = this.store.get(scheduleId);
    if (schedule) this.emit(schedule.conversationId);
  }

  private emit(conversationId: string): void {
    for (const listener of this.listeners) listener(conversationId);
  }
}
