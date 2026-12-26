import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";

/**
 * A small JSON file read once and rewritten whole (temporary file, then rename) on each change,
 * readable only by this user. Plugin state lives in files like this, never in Moshi's database
 * (keeps 0.7.3 databases compatible). A missing or corrupt file reads as `fallback`.
 */
export class JsonFile<T> {
  private value: T | undefined;

  constructor(private readonly path: string, private readonly fallback: () => T, private readonly validate: (value: unknown) => T | undefined = (value) => value as T) {}

  read(): T {
    if (this.value === undefined) {
      try {
        this.value = this.validate(JSON.parse(readFileSync(this.path, "utf8"))) ?? this.fallback();
      } catch {
        this.value = this.fallback();
      }
    }
    return this.value;
  }

  write(value: T): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    renameSync(temporary, this.path);
    this.value = value;
  }

  update(change: (value: T) => T): T {
    const next = change(this.read());
    this.write(next);
    return next;
  }
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Async paths for scheduler and worker storage. Propagate I/O failures instead of
 * replacing unreadable state with an empty snapshot on the next write. */
export async function readPluginRecord(path: string): Promise<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return isRecord(value) ? value : {};
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

export async function writePluginJson(path: string, json: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${json}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Only the current write and one coalesced successor can be outstanding. Each
 * caller waits for the rename covering its version, including on a busy file. */
export class PluginSnapshotWriter {
  private active?: Promise<void>;
  private queued?: Promise<void>;
  constructor(private readonly path: string, private latest?: object) {}

  save(snapshot: object): Promise<void> {
    if (snapshot === this.latest) return this.queued ?? this.active ?? Promise.resolve();
    this.latest = snapshot;
    return this.queued ??= (this.active ?? Promise.resolve()).catch(() => undefined).then(async () => {
      this.active = this.queued;
      this.queued = undefined;
      const next = this.latest!;
      try {
        await writePluginJson(this.path, JSON.stringify(next));
      } catch (error) {
        if (this.latest === next) this.latest = undefined;
        throw error;
      } finally {
        this.active = undefined;
      }
    });
  }
}
