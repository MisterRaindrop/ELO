interface TargetWork {
  update: Promise<void>;
  checks: Set<Promise<void>>;
  pending: number;
}

export function agentCliUpdateTargetKey(hostConnectionKey: string, canonicalTarget: string): string {
  return JSON.stringify([hostConnectionKey, canonicalTarget]);
}

/** Each writer reserves its turn before waiting, so later checks cannot starve an update. */
export class AgentCliUpdateGate {
  private readonly targets = new Map<string, TargetWork>();

  checkThroughGate<T>(targetKey: string, fn: () => T | Promise<T>): Promise<T> {
    const work = this.reserve(targetKey);
    const result = work.update.then(fn);
    const check = result.then(() => undefined, () => undefined);
    work.checks.add(check);
    return result.finally(() => {
      work.checks.delete(check);
      this.release(targetKey, work);
    });
  }

  updateThroughGate<T>(targetKey: string, fn: () => T | Promise<T>): Promise<T> {
    const work = this.reserve(targetKey);
    const result = Promise.all([work.update, ...work.checks]).then(fn);
    work.update = result.then(() => undefined, () => undefined);
    return result.finally(() => this.release(targetKey, work));
  }

  private reserve(key: string): TargetWork {
    let work = this.targets.get(key);
    if (!work) {
      work = { update: Promise.resolve(), checks: new Set(), pending: 0 };
      this.targets.set(key, work);
    }
    work.pending += 1;
    return work;
  }

  private release(key: string, work: TargetWork): void {
    work.pending -= 1;
    if (!work.pending) this.targets.delete(key);
  }
}

type ReleaseSlot = () => void;

export class AsyncSemaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(limit = 3) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Invalid semaphore limit");
    this.available = limit;
  }

  acquire(signal?: AbortSignal): Promise<ReleaseSlot> {
    signal?.throwIfAborted();
    if (this.available > 0) {
      this.available -= 1;
      return Promise.resolve(this.createRelease());
    }
    return new Promise((resolve, reject) => {
      const grant = (): void => {
        signal?.removeEventListener("abort", cancel);
        resolve(this.createRelease());
      };
      const cancel = (): void => {
        this.waiters.splice(this.waiters.indexOf(grant), 1);
        reject(signal?.reason);
      };
      this.waiters.push(grant);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  private createRelease(): ReleaseSlot {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) next();
      else this.available += 1;
    };
  }
}
