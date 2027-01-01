import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ZodType } from "zod";

// Serialize swaps and read-modify-write removals, including across service recreation.
const writes = new Map<string, Promise<void>>();

export async function flushCatalogCaches(): Promise<void> {
  // Include replacements queued while the previous write was draining.
  while (writes.size) await Promise.all(writes.values());
}

/** Optional, best-effort storage. Never serialize an unchecked object, even to a temporary file. */
export class CatalogCacheFile<T> {
  constructor(private readonly path: string | undefined, private readonly schema: ZodType<T>) {}

  private async readFile(path: string): Promise<T | undefined> {
    try { return this.schema.parse(JSON.parse(await readFile(path, "utf8"))); }
    catch { return undefined; }
  }

  async read(): Promise<T | undefined> {
    if (!this.path) return;
    await writes.get(this.path);
    return this.readFile(this.path);
  }

  private enqueue(path: string, operation: () => Promise<void>): Promise<void> {
    const pending = (writes.get(path) ?? Promise.resolve()).then(operation).catch(() => {
      // Cache failures must not break discovery or the next write.
    }).finally(() => {
      if (writes.get(path) === pending) writes.delete(path);
    });
    writes.set(path, pending);
    return pending;
  }

  private async replace(path: string, data: string): Promise<void> {
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(temp, data, { mode: 0o600, flag: "wx" });
      await rename(temp, path);
    } catch {
      await rm(temp, { force: true }).catch(() => undefined);
    }
  }

  async write(value: T): Promise<void> {
    const path = this.path;
    if (!path) return;
    // Capture the complete snapshot before yielding. The caller may mutate it immediately.
    const checked = this.schema.safeParse(value);
    if (!checked.success) return;
    const data = JSON.stringify(checked.data);
    return this.enqueue(path, () => this.replace(path, data));
  }

  async update(update: (value: T) => void): Promise<void> {
    const path = this.path;
    if (!path) return;
    return this.enqueue(path, async () => {
      const value = await this.readFile(path);
      if (!value) return;
      update(value);
      await this.replace(path, JSON.stringify(this.schema.parse(value)));
    });
  }
}
