import { realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import type { CoreDatabase } from "../core/database";
import { WorktreeTimer } from "../health/worktree-timing";
import type { RemoteCommandRunner } from "../remote";
import { parseTrashAnswer } from "./worktree-cleanup-protocol";
import { worktreeCleanupScript } from "./worktree-cleanup-script";

const RUN_SECONDS = 300;
const RETRY_EVERY_MS = 10 * 60_000;
const MAX_ATTEMPTS = 5;
/** More than this many waiting means that they come faster than they go, or cannot go. */
const BACKLOG = 20;

/** One deletion's place in the trash, as the host script takes it. */
export interface WorktreeTrashPlace {
  root: string;
  id: string;
}

export interface WorktreeTrashOptions {
  core: CoreDatabase;
  /** On this Mac, in the data directory. Created when it is first needed. */
  root: string;
  /** The directories Moshi keeps its worktrees in: only what is in one of them is moved away. */
  managed: readonly string[];
  /** Off: worktrees are deleted in place. What is in the trash already is deleted all the same. */
  enabled: () => boolean;
  runner: RemoteCommandRunner;
  /** This Mac. */
  host: HostRecord;
  now?: () => number;
}

/**
 * Worktrees on this Mac that are gone from git, whose files are still to be deleted: one after another,
 * in the background, also those a former run of the app left. The host script (Trash) moves them here.
 * Files are deleted only when this table says so and the script, too, finds the removal was over.
 */
export class WorktreeTrash {
  private emptying: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(private readonly options: WorktreeTrashOptions) {
    options.core.db.exec(`
      CREATE TABLE IF NOT EXISTS worktree_trash (
        id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        updated_at INTEGER NOT NULL
      )
    `);
  }

  /** Where the worktree of this real path may be moved to; undefined when it has to be deleted in place. */
  place(path: string, id: string): WorktreeTrashPlace | undefined {
    if (process.platform === "win32" || !this.options.enabled()) return undefined;
    const managed = this.options.managed.some((root) => {
      try {
        return path.startsWith(`${realpathSync.native(root)}/`);
      } catch {
        return false;
      }
    });
    return managed ? { root: this.options.root, id } : undefined;
  }

  /** Its removal is over, and its files wait in the trash. */
  add(id: string): void {
    this.options.core.db.prepare("INSERT OR IGNORE INTO worktree_trash (id, state, updated_at) VALUES (?, 'gc_ready', ?)").run(id, this.now());
    const waiting = this.waiting().length;
    if (waiting > BACKLOG) console.warn(`${waiting} 个已删除的 worktree 还有文件没清理（${this.options.root}）`);
    void this.empty();
  }

  /** Goes through what waits, each once. What fails is tried again later; after five times it is left alone. */
  empty(): Promise<void> {
    return this.emptying ??= (async () => {
      const tried = new Set<string>();
      for (;;) {
        const round = this.waiting().filter((id) => !tried.has(id));
        if (!round.length) break;
        for (const id of round) if (!this.stopped && await this.delete(id)) tried.add(id);
      }
    })().finally(() => {
      this.emptying = undefined;
      if (this.stopped || this.timer || !this.waiting().length) return;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.empty();
      }, RETRY_EVERY_MS);
      this.timer.unref?.();
    }).catch((error) => console.error("清理已删除的 worktree 失败", error));
  }

  /** At the start of the app, once the deletions it was closed on are settled. */
  async resume(): Promise<void> {
    const ids = await readdir(join(this.options.root, "ready")).catch(() => []);
    // The database is closed by then.
    if (this.stopped) return;
    const known = new Set((this.options.core.db.prepare("SELECT id FROM worktree_trash").all() as Array<{ id: string }>).map(({ id }) => id));
    const unknown = ids.filter((id) => !known.has(id));
    // An older database, say. Not deleted without its word.
    if (unknown.length) console.warn(`${join(this.options.root, "ready")} 里有 ${unknown.length} 个没有记录的目录，ELO 不会清理：${unknown.slice(0, 5).join(", ")}`);
    await this.empty();
  }

  /** What is being deleted goes on with the next start of the app. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private waiting(): string[] {
    if (this.stopped) return [];
    return (this.options.core.db.prepare("SELECT id FROM worktree_trash WHERE state = 'gc_ready' ORDER BY attempts, updated_at, rowid").all() as Array<{ id: string }>).map(({ id }) => id);
  }

  /** One run at one worktree's files; false when there are more of them to delete right away. */
  private async delete(id: string): Promise<boolean> {
    const { core, runner, host, root } = this.options;
    const timer = new WorktreeTimer({ operation: "empty", source: "cleanup" });
    let done: boolean | "busy" = false;
    let failure: string | undefined;
    try {
      const { stdout } = await runner.run(host, ["python3", "-I", "-B", "-c", worktreeCleanupScript], {
        stdin: JSON.stringify({ v: 1, op: "gc", seconds: RUN_SECONDS, trash: { root, id } }),
        timeoutMs: (RUN_SECONDS + 20) * 1000,
      });
      done = parseTrashAnswer(stdout);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    timer.mark("unlink");
    if (this.stopped) return true;
    timer.finish(failure === undefined, { done: done === true });
    if (done === true) core.db.prepare("DELETE FROM worktree_trash WHERE id = ?").run(id);
    if (failure === undefined) return done !== false;
    core.db.prepare(`
      UPDATE worktree_trash SET attempts = attempts + 1, state = CASE WHEN attempts + 1 >= ? THEN 'quarantined' ELSE state END, last_error = ?, updated_at = ?
      WHERE id = ?
    `).run(MAX_ATTEMPTS, failure.slice(0, 500), this.now(), id);
    console.warn(`没能清理已删除的 worktree（${join(root, "ready", id)}）：${failure}`);
    return true;
  }
}
