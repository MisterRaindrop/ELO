import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

const SETTINGS_VERSION = 1;
const MAX_SOURCES = 1_000;
const MAX_KEY = 300;

/**
 * Which computers search runs on, kept in session-search.json in Moshi's data directory (not the
 * database, which stays as 0.7.3 reads it). Off until the user turns it on, as in Orca: turning it
 * on is what lets Moshi read every conversation there into an index.
 */
export class SessionSearchSettings {
  readonly filePath: string;
  private enabled = new Set<string>();
  private loading: Promise<void> | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: { dataDirectory: string; fileName?: string }) {
    this.filePath = path.join(options.dataDirectory, options.fileName ?? "session-search.json");
  }

  load(): Promise<void> {
    this.loading ??= this.read();
    return this.loading;
  }

  private async read(): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fs.readFile(this.filePath, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        // A damaged file turns search off everywhere rather than guessing; it is kept aside.
        await fs.rename(this.filePath, `${this.filePath}.damaged`).catch(() => undefined);
      }
      return;
    }
    const value = parsed as { version?: unknown; enabled?: unknown } | null;
    if (!value || value.version !== SETTINGS_VERSION || !Array.isArray(value.enabled)) return;
    this.enabled = new Set(value.enabled.filter((key): key is string => typeof key === "string" && key.length > 0 && key.length <= MAX_KEY).slice(0, MAX_SOURCES));
  }

  isEnabled(key: string): boolean {
    return this.enabled.has(key);
  }

  /** Turns search on or off for each key, keeping only `known` keys (hosts removed since are forgotten), and saves. */
  set(changes: ReadonlyMap<string, boolean>, known?: ReadonlySet<string>): Promise<void> {
    // One change at a time, each from the state the one before saved.
    const apply = (): Promise<void> => this.apply(changes, known);
    const done = this.queue.then(apply, apply);
    this.queue = done.catch(() => undefined);
    return done;
  }

  private async apply(changes: ReadonlyMap<string, boolean>, known?: ReadonlySet<string>): Promise<void> {
    await this.load();
    const next = new Set(this.enabled);
    for (const [key, on] of changes) {
      if (!key || key.length > MAX_KEY) continue;
      if (on) next.add(key);
      else next.delete(key);
    }
    if (known) for (const key of next) if (!known.has(key)) next.delete(key);
    const text = JSON.stringify({ version: SETTINGS_VERSION, enabled: [...next].slice(0, MAX_SOURCES) }, null, 2) + "\n";
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(temporaryPath, text, { encoding: "utf8", mode: 0o600 });
      await fs.rename(temporaryPath, this.filePath);
    } catch (error) {
      await fs.unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
    // Only once it is saved: a failed write leaves search as it was.
    this.enabled = next;
  }
}
