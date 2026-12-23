export interface PruneHiddenModelsOptions<T> {
  /** Keys that must never be evicted (e.g. open tabs, active editors, dirty buffers). */
  protectedKeys: ReadonlySet<string>;
  /** Maximum number of non-protected (hidden/closed) models to keep warm. */
  maxHiddenCount: number;
  /** Maximum total estimated bytes across non-protected models. */
  maxHiddenBytes: number;
  /** Estimate memory footprint (bytes) of a cached model. */
  estimateBytes: (model: T) => number;
  /** Called for each evicted entry after removal from the map. */
  onEvict: (key: string, model: T) => void;
}

/** Moves an existing key to the most-recently-used tail of a Map. */
export function touchLruKey<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
}

/**
 * Evicts oldest non-protected entries from an insertion-ordered Map until both
 * hidden count and hidden byte budgets are satisfied. Protected entries are
 * never evicted.
 */
export function pruneHiddenModels<T>(
  models: Map<string, T>,
  options: PruneHiddenModelsOptions<T>,
): number {
  const { protectedKeys, maxHiddenCount, maxHiddenBytes, estimateBytes, onEvict } = options;
  const hidden: Array<{ key: string; model: T; bytes: number }> = [];
  let totalHiddenBytes = 0;

  for (const [key, model] of models) {
    if (protectedKeys.has(key)) continue;
    const bytes = Math.max(0, estimateBytes(model));
    hidden.push({ key, model, bytes });
    totalHiddenBytes += bytes;
  }

  let remainingCount = hidden.length;
  let evicted = 0;

  for (const entry of hidden) {
    if (remainingCount <= maxHiddenCount && totalHiddenBytes <= maxHiddenBytes) break;
    models.delete(entry.key);
    onEvict(entry.key, entry.model);
    remainingCount -= 1;
    totalHiddenBytes -= entry.bytes;
    evicted += 1;
  }

  return evicted;
}
