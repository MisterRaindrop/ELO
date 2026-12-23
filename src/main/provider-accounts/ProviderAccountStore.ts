import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  normalizeStoredProviderAccounts,
  type ProviderAccountPreferences,
  type StoredProviderAccountsData,
} from "../../shared/provider-accounts";

const STORE_VERSION = 1;
export const backgroundUsagePollingPreference = {
  cursor: "cursorUsagePolling",
  opencode: "opencodeUsagePolling",
  antigravity: "antigravityUsagePolling",
} as const;
export type BackgroundUsagePollingProvider = keyof typeof backgroundUsagePollingPreference;
type UsagePollingPreference = typeof backgroundUsagePollingPreference[BackgroundUsagePollingProvider];
export type ProviderAccountSettings = ProviderAccountPreferences & Partial<Record<UsagePollingPreference, boolean>>;
type StoredAccounts = StoredProviderAccountsData & { preferences: ProviderAccountSettings };

/** Keep unset preferences absent so partial updates preserve explicit opt-outs. */
export function readUsagePollingPreferences(value: unknown, strict = false): Partial<Record<UsagePollingPreference, boolean>> {
  const preferences: Partial<Record<UsagePollingPreference, boolean>> = {};
  if (!value || typeof value !== "object") return preferences;
  const input = value as Record<string, unknown>;
  for (const key of Object.values(backgroundUsagePollingPreference)) {
    if (typeof input[key] === "boolean") preferences[key] = input[key];
    else if (strict && input[key] !== undefined) throw new Error("无效的后台额度轮询设置");
  }
  return preferences;
}

function normalizeAccounts(value: unknown): StoredAccounts {
  const normalized = normalizeStoredProviderAccounts(value);
  const preferences = value && typeof value === "object" && "preferences" in value ? value.preferences : undefined;
  return {
    ...normalized,
    preferences: { ...normalized.preferences, ...readUsagePollingPreferences(preferences) },
  };
}

function recoveredAccounts(): StoredAccounts {
  return normalizeAccounts({
    preferences: {
      claudeUsagePolling: false,
      cursorUsagePolling: false,
      opencodeUsagePolling: false,
      antigravityUsagePolling: false,
    },
  });
}

/**
 * 设置 › AI 提供商账户, kept in provider-accounts.json in Moshi's data directory.
 * Written whole through a temporary file and rename so a crash never leaves half a file;
 * a damaged file is moved aside to `.damaged` and polling stays off until configured again.
 */
export class ProviderAccountStore {
  readonly filePath: string;
  private loading: Promise<StoredAccounts> | undefined;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(options: { dataDirectory: string; fileName?: string }) {
    this.filePath = path.join(options.dataDirectory, options.fileName ?? "provider-accounts.json");
  }

  async get(): Promise<StoredAccounts> {
    if (!this.loading) {
      const pending = this.read().catch((error) => {
        if (this.loading === pending) this.loading = undefined;
        throw error;
      });
      this.loading = pending;
    }
    return cloneStoredData(await this.loading);
  }

  async set(value: unknown): Promise<StoredAccounts> {
    const data = normalizeAccounts(value);
    const saved = this.writing.then(
      () => this.writeAtomic(data),
      () => this.writeAtomic(data),
    );
    this.writing = saved.catch(() => undefined);
    await saved;
    this.loading = Promise.resolve(data);
    return cloneStoredData(data);
  }

  async update(
    updater: (current: StoredAccounts) => StoredAccounts | Promise<StoredAccounts>,
  ): Promise<StoredAccounts> {
    const run = async (): Promise<StoredAccounts> => {
      const current = await this.get();
      const next = normalizeAccounts(await updater(current));
      await this.writeAtomic(next);
      this.loading = Promise.resolve(next);
      return cloneStoredData(next);
    };
    const saved = this.writing.then(run, run);
    this.writing = saved.catch(() => undefined);
    return saved;
  }

  private async writeAtomic(data: StoredAccounts): Promise<void> {
    const text = JSON.stringify({ version: STORE_VERSION, ...data }, null, 2) + "\n";
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(temporaryPath, text, { encoding: "utf8", mode: 0o600 });
      await fs.rename(temporaryPath, this.filePath);
    } catch (error) {
      await fs.unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }

  private async read(): Promise<StoredAccounts> {
    const damagedPath = `${this.filePath}.damaged`;
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // The backup distinguishes a restart after recovery from a fresh install.
      try {
        await fs.lstat(damagedPath);
        return recoveredAccounts();
      } catch (backupError) {
        if ((backupError as NodeJS.ErrnoException).code !== "ENOENT") throw backupError;
        return normalizeAccounts(undefined);
      }
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !("version" in parsed)) {
      await fs.rename(this.filePath, damagedPath).catch(() => undefined);
      return recoveredAccounts();
    }
    const version = (parsed as { version: unknown }).version;
    if (version !== STORE_VERSION) {
      throw new Error(`Unsupported provider accounts version: ${String(version)}`);
    }
    return normalizeAccounts(parsed);
  }
}

function cloneStoredData(data: StoredAccounts): StoredAccounts {
  return {
    activeAccounts: { ...data.activeAccounts },
    accounts: data.accounts.map((account) => ({ ...account })),
    preferences: { ...data.preferences },
  };
}
