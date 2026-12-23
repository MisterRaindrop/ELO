import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { WorktreeCleanupIgnoreEntry } from "../../shared/worktree-cleanup";

const STORE_VERSION = 1;
const MAX_ENTRIES = 2_000;

/**
 * The worktree cleanup suggestions the user chose to ignore (worktree-cleanup.json in Moshi's data
 * directory), by host and path, with the fingerprint of the state they ignored: when the worktree
 * changes the suggestion comes back (Orca's dismissals). A damaged file is set aside, not deleted.
 */
export class WorktreeCleanupStore {
  readonly filePath: string;
  private entries: WorktreeCleanupIgnoreEntry[] | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: { dataDirectory: string; fileName?: string }) {
    this.filePath = path.join(options.dataDirectory, options.fileName ?? "worktree-cleanup.json");
  }

  list(): Promise<WorktreeCleanupIgnoreEntry[]> {
    return this.exclusive(async () => structuredClone(await this.load()));
  }

  /** Ignores (or re-ignores, with the new fingerprint) one worktree. */
  ignore(entry: WorktreeCleanupIgnoreEntry): Promise<WorktreeCleanupIgnoreEntry[]> {
    return this.exclusive(async () => {
      const current = await this.load();
      const next = [...current.filter((item) => !(item.hostId === entry.hostId && item.path === entry.path)), entry].slice(-MAX_ENTRIES);
      await this.persist(next);
      return structuredClone(next);
    });
  }

  /** Stops ignoring the given worktrees (取消忽略, or ones that were deleted). */
  forget(keys: ReadonlyArray<{ hostId: string; path: string }>): Promise<WorktreeCleanupIgnoreEntry[]> {
    return this.exclusive(async () => {
      const current = await this.load();
      const next = current.filter((item) => !keys.some((key) => key.hostId === item.hostId && key.path === item.path));
      if (next.length !== current.length) await this.persist(next);
      return structuredClone(next);
    });
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async load(): Promise<WorktreeCleanupIgnoreEntry[]> {
    if (this.entries) return this.entries;
    let contents: string;
    try {
      contents = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return (this.entries = []);
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(contents);
    } catch {
      parsed = undefined;
    }
    const record = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
    if (!record || record.version !== STORE_VERSION || !Array.isArray(record.ignored)) {
      await fs.rename(this.filePath, `${this.filePath}.damaged`).catch(() => undefined);
      return (this.entries = []);
    }
    this.entries = record.ignored.flatMap((value): WorktreeCleanupIgnoreEntry[] => {
      const item = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
      return typeof item.hostId === "string" && item.hostId && typeof item.path === "string" && item.path.startsWith("/")
        && typeof item.fingerprint === "string" && typeof item.ignoredAt === "number"
        ? [{ hostId: item.hostId, path: item.path, fingerprint: item.fingerprint, ignoredAt: item.ignoredAt }]
        : [];
    }).slice(-MAX_ENTRIES);
    return this.entries;
  }

  private async persist(entries: WorktreeCleanupIgnoreEntry[]): Promise<void> {
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(temporaryPath, JSON.stringify({ version: STORE_VERSION, ignored: entries }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      await fs.rename(temporaryPath, this.filePath);
    } catch (error) {
      await fs.unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
    this.entries = entries;
  }
}
