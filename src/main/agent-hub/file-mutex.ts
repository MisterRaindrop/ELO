const queues = new Map<string, Promise<void>>();

/** The caller supplies the canonical key, normally hostId + "\0" + real config path. */
export async function withFileLock<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
  const previous = queues.get(key);
  let release!: () => void;
  const turn = new Promise<void>((resolve) => { release = resolve; });
  queues.set(key, turn);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (queues.get(key) === turn) queues.delete(key);
  }
}
