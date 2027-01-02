import type { HostRecord } from "../../shared/contracts";

/**
 * How long one worktree took to create or remove, stage by stage. Later steps of the worktree plan
 * (staged removal, pre-warmed checkouts) are decided on these numbers. Times and kinds only: never a
 * path, repository, branch or host name.
 */
export interface WorktreeTiming {
  /** `empty`: the files of a worktree that was removed before. */
  operation: "create" | "remove" | "empty";
  source: "session" | "autopilot" | "cleanup";
  ok: boolean;
  /** Milliseconds by stage, in the order they ran; a stage that ran twice is summed. */
  stagesMs: Record<string, number>;
  totalMs: number;
  detail?: Record<string, string | number | boolean>;
}

/** `host` says where it ran (absent: this Mac); the sink reduces it to local or ssh. */
type WorktreeTimingSink = (timing: WorktreeTiming, host: HostRecord | undefined) => void;

let sink: WorktreeTimingSink | undefined;

export function setWorktreeTimingSink(next: WorktreeTimingSink | undefined): void {
  sink = next;
}

export class WorktreeTimer {
  private readonly started = performance.now();
  private last = this.started;
  private readonly stagesMs: Record<string, number> = {};

  constructor(private readonly kind: Pick<WorktreeTiming, "operation" | "source">, private readonly host?: HostRecord) {}

  /** Ends a stage: the time since the previous one ended is its own. */
  mark(stage: string): void {
    const now = performance.now();
    this.stagesMs[stage] = Math.round((this.stagesMs[stage] ?? 0) + now - this.last);
    this.last = now;
  }

  finish(ok: boolean, detail?: WorktreeTiming["detail"]): void {
    try {
      sink?.({
        ...this.kind, ok, stagesMs: this.stagesMs, totalMs: Math.round(performance.now() - this.started), ...(detail ? { detail } : {}),
      }, this.host);
    } catch {
      // Measuring must never fail the operation it measures.
    }
  }
}
