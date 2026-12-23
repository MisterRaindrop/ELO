import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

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
