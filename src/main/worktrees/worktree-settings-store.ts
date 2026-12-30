import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { HostRecord } from "../../shared/contracts";
import { sanitizeWorktreeRepoSettings, type WorktreeRepoSettings, type WorktreeSettingsSaveResult } from "../../shared/worktrees";

const STORE_VERSION = 1;
const MAX_REPOS = 1_000;

type Machine = Pick<HostRecord, "id" | "address" | "sshPort" | "username">;

/**
 * Which machine a host record reaches: its address, ssh port and account. Editing any of them
 * keeps the record's id, so a setup script saved for the old machine must not run on the new one.
 */
export function machineIdentity(host: Machine): string {
  return [host.address.trim().toLowerCase(), String(host.sshPort), host.username.trim()].join("\u0000");
}

/** machineIdentity as the window may hold it: a short digest, sent back with a save. */
export function machineToken(host: Machine): string {
  return createHash("sha256").update(machineIdentity(host)).digest("hex").slice(0, 16);
}

interface StoredSettings extends Omit<WorktreeRepoSettings, "machine"> {
  /** machineIdentity of the host when they were saved. */
  machine: string;
}

/**
 * Each repository's worktree settings (worktree-settings.json in Moshi's data directory), by host
 * and main checkout path: the gitignored directories shared into each new worktree and the setup
 * script run in it (Orca's per-repository Worktree Shared Paths and setup script, kept as Moshi's
 * own settings, never in the repository). They are bound to the machine they were saved for: when
 * the host record now reaches another machine they come back marked `needsConfirmation` and are
 * not used until saved again. A damaged file is set aside, not deleted.
 */
export class WorktreeSettingsStore {
  readonly filePath: string;
  private entries: StoredSettings[] | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: { dataDirectory: string; fileName?: string }) {
    this.filePath = path.join(options.dataDirectory, options.fileName ?? "worktree-settings.json");
  }

  /** One repository's settings on the host's machine; empty ones when nothing is kept for it. */
  get(host: Machine, repo: string): Promise<WorktreeRepoSettings> {
    return this.exclusive(async () => {
      return this.current(host, repo);
    });
  }

  /**
   * Saves from a window that read the settings for machine `expected` (machineToken). When the host
   * reaches another machine now, nothing is saved: the answer carries the settings for that one,
   * which the window shows for confirmation.
   */
  saveFor(host: Machine, repo: string, expected: unknown, value: unknown): Promise<WorktreeSettingsSaveResult> {
    return this.exclusive(async () => {
      if (expected !== machineToken(host)) return { ok: false, machineChanged: true, settings: await this.current(host, repo) };
      return { ok: true, settings: await this.write(host, repo, value) };
    });
  }

  private async current(host: Machine, repo: string): Promise<WorktreeRepoSettings> {
    const machine = machineToken(host);
    const found = (await this.load()).find((entry) => entry.hostId === host.id && entry.repo === repo);
    if (!found) return { hostId: host.id, repo, sharedDirectories: [], machine };
    const { machine: savedFor, ...settings } = structuredClone(found);
    return savedFor === machineIdentity(host) ? { ...settings, machine } : { ...settings, needsConfirmation: true, machine };
  }

  /** Replaces a repository's settings with a cleaned copy of `value`, for the host's machine; empty settings are forgotten. */
  save(host: Machine, repo: string, value: unknown): Promise<WorktreeRepoSettings> {
    return this.exclusive(() => this.write(host, repo, value));
  }

  private async write(host: Machine, repo: string, value: unknown): Promise<WorktreeRepoSettings> {
    const clean: WorktreeRepoSettings = { hostId: host.id, repo, ...sanitizeWorktreeRepoSettings(value) };
    const others = (await this.load()).filter((entry) => !(entry.hostId === host.id && entry.repo === repo));
    const keep = clean.sharedDirectories.length > 0
      || clean.disableAutoSharedDefaults === true
      || clean.setupScript !== undefined
      || clean.launchMode !== undefined;
    await this.persist((keep ? [...others, { ...clean, machine: machineIdentity(host) }] : others).slice(-MAX_REPOS));
    return { ...structuredClone(clean), machine: machineToken(host) };
  }

  /** Forgets a deleted host's repositories. */
  removeHost(hostId: string): Promise<void> {
    return this.exclusive(async () => {
      const current = await this.load();
      const next = current.filter((entry) => entry.hostId !== hostId);
      if (next.length !== current.length) await this.persist(next);
    });
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async load(): Promise<StoredSettings[]> {
    if (this.entries) return this.entries;
    let contents: string;
    try {
      contents = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return (this.entries = []);
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(contents);
    } catch {
      parsed = undefined;
    }
    const record = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
    if (!record || record.version !== STORE_VERSION || !Array.isArray(record.repos)) {
      await fs.rename(this.filePath, `${this.filePath}.damaged`).catch(() => undefined);
      return (this.entries = []);
    }
    this.entries = record.repos.flatMap((value): StoredSettings[] => {
      const item = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
      if (typeof item.hostId !== "string" || !item.hostId || typeof item.repo !== "string" || !item.repo.startsWith("/")) return [];
      try {
        // Without a recorded machine they are not known to be for this one: confirmation first.
        return [{ hostId: item.hostId, repo: item.repo, ...sanitizeWorktreeRepoSettings(item), machine: typeof item.machine === "string" ? item.machine : "" }];
      } catch {
        return [];
      }
    }).slice(-MAX_REPOS);
    return this.entries;
  }

  private async persist(entries: StoredSettings[]): Promise<void> {
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(temporaryPath, JSON.stringify({ version: STORE_VERSION, repos: entries }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      await fs.rename(temporaryPath, this.filePath);
    } catch (error) {
      await fs.unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
    this.entries = entries;
  }
}
