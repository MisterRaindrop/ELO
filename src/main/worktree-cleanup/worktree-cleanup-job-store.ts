import type { WorktreeCleanupJob, WorktreeCleanupJobState, WorktreeCleanupRemoveResult } from "../../shared/worktree-cleanup";
import type { CoreDatabase } from "../core/database";
import type { WorktreeRemovalTarget } from "./worktree-cleanup-service";

/** A deletion as it is kept across a restart: enough to find out what became of it, never to run it again. */
export interface StoredWorktreeCleanupJob extends WorktreeCleanupJob {
  target: WorktreeRemovalTarget;
  /** Every path the worktree goes by. */
  paths: readonly string[];
  updatedAt: number;
  /** Chats to forget once the worktree is known to be gone. */
  forget: readonly string[];
}

type JobRow = {
  operation_id: string; state: string; target_json: string; row_json: string;
  forget_json: string; result_json: string | null; created_at: number; updated_at: number;
};

const STATES: ReadonlySet<string> = new Set<WorktreeCleanupJobState>(["pending", "checking", "removing", "unknown", "completed", "failed"]);

/** An ended deletion nobody took note of is not worth telling about after this long. */
const KEEP_ENDED_MS = 7 * 24 * 60 * 60_000;

/**
 * The background deletions in moshi-core.sqlite. The table is this module's own, like the other
 * stores that open after CoreDatabase: its schema version, which both engines check, stays as it is.
 */
export class WorktreeCleanupJobStore {
  constructor(private readonly core: CoreDatabase, private readonly now: () => number = Date.now) {
    core.db.exec(`
      CREATE TABLE IF NOT EXISTS worktree_cleanup_jobs (
        operation_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        target_json TEXT NOT NULL,
        row_json TEXT NOT NULL,
        forget_json TEXT NOT NULL DEFAULT '[]',
        result_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    core.db.prepare("DELETE FROM worktree_cleanup_jobs WHERE state IN ('completed', 'failed') AND updated_at < ?").run(now() - KEEP_ENDED_MS);
  }

  list(): StoredWorktreeCleanupJob[] {
    const rows = this.core.db.prepare("SELECT * FROM worktree_cleanup_jobs ORDER BY created_at, rowid").all() as JobRow[];
    return rows.flatMap((row) => {
      if (!STATES.has(row.state)) return [];
      try {
        const result = row.result_json ? JSON.parse(row.result_json) as WorktreeCleanupRemoveResult : undefined;
        return [{
          ...JSON.parse(row.row_json) as Pick<WorktreeCleanupJob, "id" | "hostId" | "repo" | "path" | "name" | "branch"> & { paths: string[] },
          operationId: row.operation_id, state: row.state as WorktreeCleanupJobState, startedAt: row.created_at, updatedAt: row.updated_at,
          target: JSON.parse(row.target_json) as WorktreeRemovalTarget, forget: JSON.parse(row.forget_json) as string[],
          ...(result ? { result } : {}),
        }];
      } catch {
        return [];
      }
    });
  }

  save(job: StoredWorktreeCleanupJob): void {
    const { id, hostId, repo, path, paths, name, branch } = job;
    this.core.db.prepare(`
      INSERT INTO worktree_cleanup_jobs (operation_id, state, target_json, row_json, forget_json, result_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(operation_id) DO UPDATE SET state = excluded.state, forget_json = excluded.forget_json,
        result_json = excluded.result_json, updated_at = excluded.updated_at
    `).run(
      job.operationId, job.state, JSON.stringify(job.target), JSON.stringify({ id, hostId, repo, path, paths, name, ...(branch ? { branch } : {}) }),
      JSON.stringify(job.forget), job.result ? JSON.stringify(job.result) : null, job.startedAt, job.updatedAt,
    );
  }

  delete(operationId: string): void {
    this.core.db.prepare("DELETE FROM worktree_cleanup_jobs WHERE operation_id = ?").run(operationId);
  }
}
