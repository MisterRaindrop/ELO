export type ResourceState = "active" | "warm" | "cold" | "archived";

export interface ResourcePolicy {
  idleTimeoutMs: number;
  /** Only hidden, live resources count against this budget. */
  maxWarm?: number;
}

interface Entry {
  state: ResourceState;
  release?: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface Category {
  policy: ResourcePolicy;
  entries: Map<string, Entry>;
  warm: Set<string>;
}

/**
 * A cold slot keeps its identity but no live handle. Its owner retains the
 * lightweight restore metadata. Archiving removes the slot altogether.
 */
export class ResourceManager {
  private readonly categories = new Map<string, Category>();

  constructor(policies: Record<string, ResourcePolicy>) {
    for (const [name, policy] of Object.entries(policies)) {
      if (!Number.isSafeInteger(policy.idleTimeoutMs) || policy.idleTimeoutMs < 0 || policy.idleTimeoutMs > 2_147_483_647
        || (policy.maxWarm !== undefined && (!Number.isSafeInteger(policy.maxWarm) || policy.maxWarm < 0))) {
        throw new RangeError(`Invalid resource policy: ${name}`);
      }
      this.categories.set(name, { policy, entries: new Map(), warm: new Set() });
    }
  }

  private category(name: string): Category {
    const category = this.categories.get(name);
    if (!category) throw new Error(`Unknown resource category: ${name}`);
    return category;
  }

  state(name: string, id: string): ResourceState {
    return this.category(name).entries.get(id)?.state ?? "archived";
  }

  /** Register a new handle or re-activate the same handle, cancelling its deadline. */
  activate(name: string, id: string, release?: () => void): void {
    const { entries, warm } = this.category(name);
    const old = entries.get(id);
    if (old?.state === "active" && !release) return;
    const callback = release ?? old?.release;
    if (!callback) throw new Error(`Missing release callback: ${name}/${id}`);
    clearTimeout(old?.timer);
    warm.delete(id);
    entries.set(id, { state: "active", release: callback });
  }

  /** Repeated hidden geometry updates must not extend a deadline or reorder the LRU. */
  idle(name: string, id: string): void {
    const category = this.category(name);
    const { entries, warm, policy } = category;
    const entry = entries.get(id);
    if (entry?.state !== "active") return;
    entry.state = "warm";
    warm.add(id);
    entry.timer = setTimeout(() => {
      if (entries.get(id) === entry && entry.state === "warm") this.evict(category, id);
    }, policy.idleTimeoutMs);
    entry.timer.unref?.();
    if (policy.maxWarm !== undefined && warm.size > policy.maxWarm) {
      this.evict(category, warm.values().next().value!);
    }
  }

  private evict({ entries, warm }: Category, id: string): void {
    const entry = entries.get(id);
    if (entry?.state !== "warm") return;
    clearTimeout(entry.timer);
    warm.delete(id);
    entries.set(id, { state: "cold" });
    entry.release?.();
  }

  /** Forget an already closed handle, including external process exits. */
  forget(name: string, id: string): void {
    const { entries, warm } = this.category(name);
    clearTimeout(entries.get(id)?.timer);
    warm.delete(id);
    entries.delete(id);
  }

  reclaimIdle(): void {
    for (const category of this.categories.values()) {
      for (const id of [...category.warm]) this.evict(category, id);
    }
  }

  disposeAll(): void {
    const failures: unknown[] = [];
    for (const { entries, warm } of this.categories.values()) {
      warm.clear();
      for (const [id, entry] of entries) {
        clearTimeout(entry.timer);
        entries.delete(id);
        try { entry.release?.(); } catch (error) { failures.push(error); }
      }
    }
    if (failures.length) throw new AggregateError(failures, "Failed to release resources");
  }
}
