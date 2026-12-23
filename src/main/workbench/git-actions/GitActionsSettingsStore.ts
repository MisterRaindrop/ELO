import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { normalizeGitActionsSettings, type GitActionsSettings } from "../../../shared/git-actions";

const SETTINGS_VERSION = 1;

/**
 * 设置 › Git, kept in git-actions.json in Moshi's data directory (not the database, so a 0.7.3
 * database stays as it was). Written whole, through a temporary file and a rename, so a crash never
 * leaves half a file; a damaged file is set aside and the defaults are used.
 */
export class GitActionsSettingsStore {
  readonly filePath: string;
  private loading: Promise<GitActionsSettings> | undefined;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(options: { dataDirectory: string; fileName?: string }) {
    this.filePath = path.join(options.dataDirectory, options.fileName ?? "git-actions.json");
  }

  get(): Promise<GitActionsSettings> {
    this.loading ??= this.read();
    return this.loading;
  }

  set(value: unknown): Promise<GitActionsSettings> {
    return this.update(() => value);
  }

  /** Resolve a patch against the last committed desktop or mobile save. */
  update(change: (current: GitActionsSettings) => unknown): Promise<GitActionsSettings> {
    const saved = this.writing.then(async () => {
      const settings = normalizeGitActionsSettings(change(await this.get()));
      const text = JSON.stringify({ version: SETTINGS_VERSION, ...settings }, null, 2) + "\n";
      const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
      await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      try {
        await fs.writeFile(temporaryPath, text, { encoding: "utf8", mode: 0o600 });
        await fs.rename(temporaryPath, this.filePath);
      } catch (error) {
        await fs.unlink(temporaryPath).catch(() => undefined);
        throw error;
      }
      this.loading = Promise.resolve(settings);
      return settings;
    });
    this.writing = saved.catch(() => undefined);
    return saved;
  }

  private async read(): Promise<GitActionsSettings> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fs.readFile(this.filePath, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        await fs.rename(this.filePath, `${this.filePath}.damaged`).catch(() => undefined);
      }
      return normalizeGitActionsSettings(undefined);
    }
    if (!parsed || typeof parsed !== "object" || (parsed as { version?: unknown }).version !== SETTINGS_VERSION) {
      await fs.rename(this.filePath, `${this.filePath}.damaged`).catch(() => undefined);
      return normalizeGitActionsSettings(undefined);
    }
    return normalizeGitActionsSettings(parsed);
  }
}
