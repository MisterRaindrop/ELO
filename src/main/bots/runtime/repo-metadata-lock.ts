import { normalizeWorkspacePath, WorkspaceWriterBusyError } from "./checkout-writer-store";

interface RepoLock {
  acquiredAt: number;
  waiters: Set<() => void>;
}

// All callers in this process share the queue, including separate store instances.
const locks = new Map<string, RepoLock>();

/** Only hold this lock for short operations on shared Git metadata. */
export class RepoMetadataLock {
  activeLocks(): Array<{ key: string; acquiredAt: number; waiting: number }> {
    return Array.from(locks, ([key, lock]) => ({ key, acquiredAt: lock.acquiredAt, waiting: lock.waiters.size }));
  }

  async withRepoLock<T>(
    hostIdentity: string, repoCommonDir: string, fn: () => T | Promise<T>,
    { timeoutMs = 30_000 }: { timeoutMs?: number } = {},
  ): Promise<T> {
    const key = `${hostIdentity}::${normalizeWorkspacePath(hostIdentity, repoCommonDir)}`;
    let lock = locks.get(key);
    if (lock) {
      await this.wait(key, lock, timeoutMs);
    } else {
      lock = { acquiredAt: Date.now(), waiters: new Set() };
      locks.set(key, lock);
    }

    try {
      return await fn();
    } finally {
      // Transfer directly to the oldest remaining waiter. Never time out a
      // running operation, which could still be writing shared Git metadata.
      const next = lock.waiters.values().next().value;
      if (next) next();
      else locks.delete(key);
    }
  }

  private wait(key: string, lock: RepoLock, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const busy = () => new WorkspaceWriterBusyError(`Timed out after ${timeoutMs}ms waiting for repository ${key}`);
      if (timeoutMs <= 0) {
        reject(busy());
        return;
      }
      const grant = () => {
        clearTimeout(timer);
        lock.waiters.delete(grant);
        lock.acquiredAt = Date.now();
        resolve();
      };
      const timer = setTimeout(() => {
        lock.waiters.delete(grant);
        reject(busy());
      }, timeoutMs);
      lock.waiters.add(grant);
    });
  }
}
