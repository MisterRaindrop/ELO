import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";
import { promisify } from "node:util";
import type { HostRecord } from "../../shared/contracts";
import {
  isWorktreeCleanupJobActive,
  type WorktreeCleanupJob,
  type WorktreeCleanupRemoveAnswer,
  type WorktreeCleanupRemoveResult,
} from "../../shared/worktree-cleanup";
import { WORKTREE_DELETING, type WorktreeDiscard, type WorktreeGuard } from "../worktrees/worktree-guard";
import { machineIdentity } from "../worktrees/worktree-settings-store";
import type { StoredWorktreeCleanupJob, WorktreeCleanupJobStore } from "./worktree-cleanup-job-store";
import { REMOVE_ENDS_WITHIN_MS, type WorktreeCleanupActions, type WorktreeCleanupService, type WorktreeRemovalAdmission } from "./worktree-cleanup-service";

/** Deletions are mostly disk work: a batch over many repositories does not start them all at once. */
const MAX_RUNNING = 3;
const SETTLE_EVERY_MS = 15_000;
/** So many looks that fail on a host that is there, and it is not going to say what became of a deletion. */
const MAX_UNANSWERED = 20;

export interface WorktreeCleanupJobsOptions {
  service: Pick<WorktreeCleanupService, "admit" | "admitDiscard" | "settle" | "forgetWorktree">;
  store: WorktreeCleanupJobStore;
  host: (hostId: string) => Promise<HostRecord | undefined>;
  isLocal: (host: HostRecord) => boolean;
  /** This Mac's own record, for callers that do not go by one. */
  localHostId: () => string;
  /** Off: a request is answered when its deletion is over. */
  background?: () => boolean;
  /** For a deletion whose end is only found out later, when the request that started it is gone. */
  forgetChat: (chatId: string) => Promise<void>;
  /** A worktree is gone. */
  onRemoved?: (job: WorktreeCleanupJob) => void;
  now?: () => number;
}

type Admission = WorktreeCleanupRemoveResult | WorktreeRemovalAdmission;

interface LiveJob {
  job: StoredWorktreeCleanupJob;
  /** The machine it is on, by whichever host record reaches it. */
  place: string;
  /** After this, a removal that may still be running on the host without us is over. */
  overAt?: number;
  /** The look at what became of it that is under way. */
  settling?: Promise<void>;
  /** Looks its host failed to answer. */
  unanswered?: number;
}

interface Waiting {
  live: LiveJob;
  admission: WorktreeRemovalAdmission;
  actions: WorktreeCleanupActions;
  done: (result: WorktreeCleanupRemoveResult) => void;
}

const inside = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);

/** As `inside`, for a `~` only its own machine could resolve: any worktree it could mean counts. */
const mayLieIn = (path: string, root: string): boolean => path.startsWith("~/")
  ? root.split("/").some((_, index, parts) => index > 0 && inside(path.slice(1), `/${parts.slice(index).join("/")}`))
  : inside(path, root);

const repositoryKey = ({ place, job }: LiveJob): string => `${place}\u0000${job.target.common}`;

/** As windows see it. */
const shown = ({ target: _target, paths: _paths, updatedAt: _updatedAt, forget: _forget, ...job }: StoredWorktreeCleanupJob): WorktreeCleanupJob => job;

/**
 * Worktree deletions that outlive the request. The service decides and deletes; this keeps them in
 * order (one at a time in a repository), keeps work out of a worktree while it is being deleted, and
 * remembers each one so that a restart or a lost connection ends in an answer. A deletion is started
 * once: when its end was not seen, the host is asked what is there now.
 */
export class WorktreeCleanupJobs implements WorktreeGuard {
  private readonly live = new Map<string, LiveJob>();
  private readonly waiting: Waiting[] = [];
  private readonly running = new Map<string, Promise<void>>();
  private readonly uses = new Set<{ place: string; paths: readonly string[] }>();
  private readonly listeners = new Set<(job: WorktreeCleanupJob) => void>();
  /** The machines being asked what became of their deletions. */
  private readonly settling = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(private readonly options: WorktreeCleanupJobsOptions) {
    for (const job of options.store.list()) {
      this.live.set(job.operationId, { job, place: "", overAt: job.updatedAt + REMOVE_ENDS_WITHIN_MS });
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  subscribe(listener: (job: WorktreeCleanupJob) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  list(): WorktreeCleanupJob[] {
    return [...this.live.values()].map(({ job }) => shown(job));
  }

  get active(): number {
    return [...this.live.values()].filter(({ job }) => isWorktreeCleanupJobActive(job)).length;
  }

  /** A window told the user how these ended. */
  seen(value: unknown): void {
    const ids: unknown = typeof value === "object" && value !== null ? (value as { operationIds?: unknown }).operationIds : undefined;
    for (const id of Array.isArray(ids) ? ids.slice(0, 2_000) : []) {
      const entry = typeof id === "string" ? this.live.get(id) : undefined;
      if (!entry || isWorktreeCleanupJobActive(entry.job)) continue;
      this.live.delete(entry.job.operationId);
      this.options.store.delete(entry.job.operationId);
    }
  }

  /** As the window asks for it. */
  remove(value: unknown, actions: WorktreeCleanupActions): Promise<WorktreeCleanupRemoveAnswer> {
    return this.options.background?.() === false ? this.run(value, actions) : this.start(value, actions);
  }

  /** Takes a deletion on and answers at once; its job tells the rest. A request that is not allowed is answered with why. */
  async start(value: unknown, actions: WorktreeCleanupActions): Promise<WorktreeCleanupRemoveAnswer> {
    const taken = await this.take(this.options.service.admit(value), actions);
    return "result" in taken ? taken.result : { id: taken.id, accepted: true, operationId: taken.operationId };
  }

  /** The same deletion for a caller that waits for its end. */
  run(value: unknown, actions: WorktreeCleanupActions): Promise<WorktreeCleanupRemoveResult> {
    return this.finish(this.options.service.admit(value), actions);
  }

  /** A deletion nobody confirmed what it takes along: refused, with the reason thrown, when that is anything. */
  async discard(host: HostRecord | undefined, request: WorktreeDiscard): Promise<void> {
    if (process.platform === "win32" && (!host || this.options.isLocal(host))) {
      // The checks are a POSIX host's: on Windows git's own refusals are all there is.
      await promisify(execFile)("git", ["-C", request.repo, "worktree", "remove", ...(request.force ? ["--force"] : []), "--", request.path]);
      return;
    }
    const admission = await this.options.service.admitDiscard({ hostId: host?.id ?? this.options.localHostId(), ...request });
    // Admitted without a session in it; one that is there by now is found by the look before the deletion.
    const refuse = async (): Promise<void> => { throw new Error("请先结束它再删除"); };
    const result = await this.finish(admission, { endSession: refuse, closeChat: refuse });
    if (!result.ok) throw new Error(result.error);
  }

  private async finish(admission: Admission, actions: WorktreeCleanupActions): Promise<WorktreeCleanupRemoveResult> {
    const taken = await this.take(admission, actions, true);
    if ("result" in taken) return taken.result;
    const result = await taken.done;
    // The caller has the answer; no window needs to be told.
    this.seen({ operationIds: [taken.operationId] });
    return result;
  }

  private async take(admission: Admission, actions: WorktreeCleanupActions, answered = false): Promise<{ result: WorktreeCleanupRemoveResult } | { id: string; operationId: string; done: Promise<WorktreeCleanupRemoveResult> }> {
    if (!("run" in admission)) return { result: admission };
    const { candidate, target } = admission;
    const refuse = (error: string): { result: WorktreeCleanupRemoveResult } => {
      admission.release();
      return { result: { id: candidate.id, ok: false, error, endedSessions: [] } };
    };
    try {
      const host = await this.options.host(candidate.hostId);
      if (!host) return refuse("这台主机已从 Moshi 中删除");
      if (this.stopped) return refuse("ELO 正在退出，没有删除");
      const place = this.place(host);
      const paths = [...new Set([candidate.path, candidate.realPath])];
      if (this.covers(place, paths)) return refuse("这个 worktree 正在删除");
      if ([...this.uses].some((use) => use.place === place && use.paths.some((path) => paths.some((root) => mayLieIn(path, root))))) {
        return refuse("有会话或任务正在用这个 worktree，请稍后再删除");
      }
      const now = this.now();
      const job: StoredWorktreeCleanupJob = {
        operationId: randomUUID(), id: candidate.id, hostId: candidate.hostId, repo: candidate.repo, path: candidate.path, name: candidate.name,
        ...(candidate.branch ? { branch: candidate.branch } : {}),
        state: "pending", startedAt: now, updatedAt: now, target, paths, forget: [], ...(answered ? { answered } : {}),
      };
      const live: LiveJob = { job, place };
      // That can take minutes, and a caller that waits (a phone, a run) would have given up by then.
      if (answered && this.mayBeRemoving(repositoryKey(live))) return refuse("这个仓库上一次删除的结果还没确认，请过几分钟再删除");
      this.options.store.save(job);
      this.live.set(job.operationId, live);
      let done!: (result: WorktreeCleanupRemoveResult) => void;
      const ended = new Promise<WorktreeCleanupRemoveResult>((resolve) => { done = resolve; });
      this.waiting.push({ live, admission, actions, done });
      this.tell(job);
      this.pump();
      return { id: candidate.id, operationId: job.operationId, done: ended };
    } catch (error) {
      admission.release();
      throw error;
    }
  }

  private pump(): void {
    if (this.stopped) return;
    for (let index = 0; index < this.waiting.length && this.running.size < MAX_RUNNING;) {
      const next = this.waiting[index]!;
      const repository = repositoryKey(next.live);
      if (this.running.has(repository) || this.mayBeRemoving(repository)) { index += 1; continue; }
      this.waiting.splice(index, 1);
      this.running.set(repository, this.delete(next).finally(() => {
        this.running.delete(repository);
        this.pump();
      }));
    }
  }

  /** A removal whose end was not seen may still be running on its host. */
  private mayBeRemoving(repository: string): boolean {
    return [...this.live.values()].some((live) => live.job.state === "unknown" && this.now() < (live.overAt ?? 0) && repositoryKey(live) === repository);
  }

  private async delete({ live, admission, actions, done }: Waiting): Promise<void> {
    let result: WorktreeCleanupRemoveResult;
    try {
      const { unknown, ...outcome } = await admission.run(actions, (step) => {
        // Past this point nothing more is written down, so nothing more may be removed.
        if (this.stopped) throw new Error("ELO 正在退出，没有删除");
        if (step.state === "removing") live.overAt = this.now() + REMOVE_ENDS_WITHIN_MS;
        this.update(live, step.state === "removing" ? { state: "removing", forget: step.forget } : { state: "checking" });
      });
      result = outcome;
      if (unknown && !this.stopped) {
        // A command on this Mac is ended with its failure, so what is there now is final.
        const host = await this.options.host(live.job.hostId).catch(() => undefined);
        if (host && this.options.isLocal(host)) live.overAt = this.now();
        this.note(live, { state: "unknown" });
        await this.settleOne(live);
        result = live.job.result ?? { ...outcome, error: `${outcome.error ? `${outcome.error}。` : ""}还不知道这个 worktree 有没有删掉，ELO 会继续确认` };
        if (!live.job.result) {
          // Whoever waited leaves without it: how it ended is for the windows to say then.
          delete live.job.answered;
          this.watch();
        }
        done(result);
        return;
      }
    } catch (error) {
      result = { id: live.job.id, ok: false, error: error instanceof Error ? error.message : String(error), endedSessions: [] };
    }
    this.end(live, result);
    done(result);
  }

  /** Follows up on the deletions the app closed on. Once, at its start. */
  async recover(): Promise<void> {
    for (const live of [...this.live.values()].filter(({ job, place }) => !place && isWorktreeCleanupJobActive(job))) {
      const { job } = live;
      const host = await this.options.host(job.hostId).catch(() => undefined);
      if (host) live.place = this.place(host);
      if (job.state === "pending" || job.state === "checking") {
        this.end(live, { id: job.id, ok: false, error: "ELO 在删除开始前退出了，没有删除", endedSessions: [] });
      } else if (job.state === "removing") {
        this.note(live, { state: "unknown" });
      }
    }
    this.watch();
    await this.settle();
  }

  /** Looks once for what became of each deletion whose end was not seen. A machine that takes long holds up its own only. */
  private async settle(): Promise<void> {
    const places = new Set([...this.live.values()].filter(({ job }) => job.state === "unknown").map(({ place }) => place));
    await Promise.all([...places].map((place) => {
      const looking = this.settling.get(place) ?? (async () => {
        for (const live of this.live.values()) {
          if (live.place === place && live.job.state === "unknown" && !this.stopped) await this.settleOne(live);
        }
      })().finally(() => this.settling.delete(place));
      this.settling.set(place, looking);
      return looking;
    }));
  }

  private settleOne(live: LiveJob): Promise<void> {
    // One that cannot be looked at now is looked at again; the others do not wait for it.
    return live.settling ??= this.lookFor(live).catch(() => undefined).finally(() => {
      live.settling = undefined;
      this.pump();
    });
  }

  private async lookFor(live: LiveJob): Promise<void> {
    const { job } = live;
    const found = await this.options.service.settle(job.target);
    if (!found || this.stopped) return;
    const failed = (error: string): void => this.end(live, { id: job.id, ok: false, error, endedSessions: [] });
    if ("unanswered" in found) {
      // The worktree is not kept from use for good because its host has no python3 any more, say.
      live.unanswered = (live.unanswered ?? 0) + 1;
      if (live.unanswered >= MAX_UNANSWERED && this.now() >= (live.overAt ?? 0)) failed(`一直没能确认这个 worktree 是否已删除，请自己检查：${found.unanswered}`);
    } else if ("error" in found) failed(found.error);
    else if (found.removed) {
      const removedChats = await this.options.service.forgetWorktree(job, job.forget, { forgetChat: this.options.forgetChat });
      this.end(live, { id: job.id, ok: true, endedSessions: [], ...(removedChats.length ? { removedChats } : {}), ...(found.branch ? { branch: found.branch } : {}) });
    } else if (this.now() >= (live.overAt ?? 0)) {
      failed(found.listed
        ? "删除中断了，这个 worktree 还在，里面的文件可能已经删掉一部分；请刷新后再看"
        : "git 已经去掉这个 worktree 的记录，但它的目录还在，请自己检查后删除");
    }
  }

  private watch(): void {
    if (this.timer || this.stopped || ![...this.live.values()].some(({ job }) => job.state === "unknown")) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.settle();
      this.watch();
    }, SETTLE_EVERY_MS);
    this.timer.unref?.();
  }

  private end(live: LiveJob, result: WorktreeCleanupRemoveResult): void {
    if (this.stopped) return;
    this.note(live, { state: result.ok ? "completed" : "failed", result });
    if (result.ok) this.options.onRemoved?.(shown(live.job));
  }

  /** So it is, also when that cannot be saved: the next start finds the job as it was last saved, and looks what became of it. */
  private note(live: LiveJob, change: Parameters<WorktreeCleanupJobs["update"]>[1]): void {
    try {
      this.update(live, change);
    } catch (error) {
      console.error("保存 worktree 删除结果失败", error);
    }
  }

  private update(live: LiveJob, change: Partial<Pick<StoredWorktreeCleanupJob, "state" | "forget" | "result">>): void {
    // The database is closed by then; what was last saved is what the next start goes by.
    if (this.stopped) return;
    live.job = { ...live.job, ...change, updatedAt: this.now() };
    try {
      this.options.store.save(live.job);
    } finally {
      this.tell(live.job);
    }
  }

  private tell(job: StoredWorktreeCleanupJob): void {
    for (const listener of this.listeners) {
      try {
        listener(shown(job));
      } catch (error) {
        console.error("通知 worktree 删除进度失败", error);
      }
    }
  }

  private place(host: HostRecord | undefined): string {
    return !host || this.options.isLocal(host) ? "local" : machineIdentity(host);
  }

  private covers(place: string, paths: readonly string[]): boolean {
    return [...this.live.values()].some(({ job, place: at }) => isWorktreeCleanupJobActive(job) && at === place
      && paths.some((path) => job.paths.some((root) => mayLieIn(path, root))));
  }

  /** The names a directory goes by, as far as they can be told from here: as written, and as trimmed, which some callers start in. */
  private names(place: string, directory: string): string[] {
    return [...new Set([directory, directory.trim()].flatMap((name) => this.namesOf(place, name)))];
  }

  private namesOf(place: string, directory: string): string[] {
    const written = directory.replace(/(?!^)\/+$/u, "");
    const path = posix.normalize(written);
    if (place !== "local") return [path];
    // As written, not normalized: ".." after a link is the parent of what it points at.
    const given = written === "~" || written.startsWith("~/") ? homedir() + written.slice(1) : written;
    const absolute = posix.normalize(given);
    // A deletion under way may have taken the directory itself already: then by the nearest one still there.
    for (let parent = given; ; parent = posix.dirname(parent)) {
      try {
        return [...new Set([absolute, posix.join(realpathSync.native(parent), given.slice(parent.length))])];
      } catch {
        if (parent === posix.dirname(parent)) return [absolute];
      }
    }
  }

  deleting(host: HostRecord | undefined, directory: string): boolean {
    if (!this.active) return false;
    const place = this.place(host);
    return this.covers(place, this.names(place, directory));
  }

  hold(host: HostRecord | undefined, directory: string): () => void {
    if (this.deleting(host, directory)) throw new Error(WORKTREE_DELETING);
    const place = this.place(host);
    const entry = { place, paths: this.names(place, directory) };
    this.uses.add(entry);
    return () => { this.uses.delete(entry); };
  }

  /** Waits a little for deletions to end before the app closes. What does not end is looked for at the next start. */
  async stop(timeoutMs: number): Promise<void> {
    for (const { live, admission, done } of this.waiting.splice(0)) {
      admission.release();
      const result = { id: live.job.id, ok: false, error: "ELO 正在退出，没有删除", endedSessions: [] };
      this.end(live, result);
      done(result);
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(this.running.values()),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    clearTimeout(timer);
    clearTimeout(this.timer);
    this.stopped = true;
  }
}
