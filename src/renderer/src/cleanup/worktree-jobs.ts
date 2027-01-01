import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  isWorktreeCleanupAccepted,
  isWorktreeCleanupJobActive,
  worktreeCleanupChannels,
  type WorktreeCleanupCandidate,
  type WorktreeCleanupJob,
  type WorktreeCleanupRemoveAnswer,
  type WorktreeCleanupRemoveResult,
} from "../../../shared/worktree-cleanup";
import type { Language } from "../../../shared/contracts";
import { worktreeKey } from "../session/worktree-groups";

type Listener = (job: WorktreeCleanupJob) => void;
type BatchListener = (job: WorktreeCleanupJob) => boolean;

export class WorktreeJobs {
  private active = new Map<string, WorktreeCleanupJob>();
  private ended = new Set<string>();
  private listeners = new Set<() => void>();
  private observers = new Set<Listener>();
  private batches = new Map<string, BatchListener>();
  private submitting = new Set<string>();
  private early = new Map<string, WorktreeCleanupJob>();

  constructor(private complete: Listener, private notify: Listener) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  snapshot = () => this.active;

  observe(listener: Listener) {
    this.observers.add(listener);
    return () => { this.observers.delete(listener); };
  }

  private publish(job: WorktreeCleanupJob) {
    const key = worktreeKey(job.hostId, job.path);
    const next = new Map(this.active);
    if (isWorktreeCleanupJobActive(job)) next.set(key, job);
    else if (next.get(key)?.operationId === job.operationId) next.delete(key);
    this.active = next;
    for (const listener of this.listeners) listener();
  }

  receive = (job: WorktreeCleanupJob) => {
    if (this.ended.has(job.operationId)) return;
    if (isWorktreeCleanupJobActive(job)) {
      this.publish(job);
      return;
    }
    this.ended.add(job.operationId);
    this.publish(job);
    // Main can finish before it answers, including when it returns a final result itself.
    if (this.submitting.has(job.id)) this.early.set(job.operationId, job);
    else this.finish(job);
  };

  private finish(job: WorktreeCleanupJob, synchronous?: WorktreeCleanupRemoveResult) {
    const handledByCaller = synchronous && synchronous.id === job.id && synchronous.ok === job.result?.ok;
    if (!handledByCaller) {
      if (job.state === "completed") this.complete(job);
      for (const listener of this.observers) listener(job);
      this.report(job);
    }
    void window.moshi.invoke(worktreeCleanupChannels.jobsSeen, { operationIds: [job.operationId] }).catch(() => undefined);
  }

  private report(job: WorktreeCleanupJob) {
    const batch = this.batches.get(job.operationId);
    this.batches.delete(job.operationId);
    if (!batch?.(job) && !job.answered) this.notify(job);
  }

  async submit(row: WorktreeCleanupCandidate, send: () => Promise<WorktreeCleanupRemoveAnswer>, batch?: BatchListener) {
    let synchronous: WorktreeCleanupRemoveResult | undefined;
    this.submitting.add(row.id);
    try {
      const answer = await send();
      if (isWorktreeCleanupAccepted(answer)) {
        if (batch) this.batches.set(answer.operationId, batch);
        this.accept(row, answer.operationId);
      } else synchronous = answer;
      return answer;
    } finally {
      this.submitting.delete(row.id);
      for (const [id, job] of this.early) {
        if (job.id !== row.id) continue;
        this.early.delete(id);
        this.finish(job, synchronous);
      }
    }
  }

  accept(row: WorktreeCleanupCandidate, operationId: string) {
    if (this.ended.has(operationId) || this.active.has(worktreeKey(row.hostId, row.path))) return;
    const { id, hostId, path, repo, name } = row;
    this.publish({ operationId, id, hostId, path, repo, name, startedAt: Date.now(), state: "pending" });
  }

  connect() {
    const bridge = window.moshi;
    if (!bridge?.onWorktreeCleanupJob) return;
    let live = true;
    const updated = new Set<string>();
    let reading = true;
    const unsubscribe = bridge.onWorktreeCleanupJob((job) => {
      if (reading) updated.add(job.operationId);
      this.receive(job);
    });
    // An event seen since subscribing is newer than the same operation in the initial list.
    void bridge.invoke<WorktreeCleanupJob[]>(worktreeCleanupChannels.jobs).then((jobs) => {
      if (!live || !Array.isArray(jobs)) return;
      for (const job of jobs) {
        if (!updated.has(job.operationId)) this.receive(job);
      }
    }).catch(() => undefined).finally(() => { reading = false; updated.clear(); });
    return () => {
      live = false;
      unsubscribe();
    };
  }
}

export const WorktreeJobsContext = createContext<WorktreeJobs | null>(null);

export function useWindowWorktreeJobs(complete: Listener, notify: Listener) {
  const callbacks = useRef({ complete, notify });
  useLayoutEffect(() => { callbacks.current = { complete, notify }; });
  const [jobs] = useState(() => new WorktreeJobs((job) => callbacks.current.complete(job), (job) => callbacks.current.notify(job)));
  useEffect(() => jobs.connect(), [jobs]);
  return jobs;
}

const empty = new Map<string, WorktreeCleanupJob>();
const snapshot = () => empty;
const subscribe = () => () => {};

export function useDeletingWorktrees() {
  const jobs = useContext(WorktreeJobsContext);
  return useSyncExternalStore(jobs?.subscribe ?? subscribe, jobs?.snapshot ?? snapshot);
}

const copy = {
  "zh-CN": { deleting: "正在删除…", waiting: "等待主机…" },
  en: { deleting: "Deleting…", waiting: "Waiting for host…" },
};

export function deletionLabel(job: WorktreeCleanupJob, language: Language) {
  return job.state === "unknown" ? copy[language].waiting : copy[language].deleting;
}
