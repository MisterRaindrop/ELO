// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cookieImportSite, isEligibleExternalCookieHost } from "../../../shared/browser-cookies/sites";
import type { BrowserCookieRefreshSummary } from "../../../shared/browser-cookies/types";
import type { CookieFingerprint, PartitionImportRecord } from "../contracts";
import { evaluateSite, type SiteObservation, summarizeSites } from "./refresh-model";

type Records = Map<string, PartitionImportRecord>;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validFingerprint(value: unknown): value is CookieFingerprint {
  return object(value) && typeof value.n === "string" && typeof value.d === "string" &&
    typeof value.p === "string" && typeof value.h === "string" && /^[\w-]{16}$/u.test(value.h) &&
    (value.e === undefined || Number.isFinite(value.e)) && (value.ho === undefined || value.ho === 1) &&
    Object.keys(value).every((k) => ["n", "d", "p", "h", "e", "ho"].includes(k));
}

function validRecord(value: unknown): value is PartitionImportRecord {
  if (!object(value) || !object(value.source) || !object(value.sites)) return false;
  const s = value.source;
  if (![s.browserFamily, s.browserLabel, s.profileDirectory, s.profileName].every((v) => typeof v === "string") ||
      typeof value.full !== "boolean" || !Number.isFinite(value.lastImportAt) ||
      !(value.lastRefreshedAt === null || Number.isFinite(value.lastRefreshedAt))) return false;
  return Object.entries(value.sites).every(([site, record]) => {
    if (
      !object(record) ||
      !isEligibleExternalCookieHost(site) ||
      cookieImportSite(site) !== site ||
      !Number.isFinite(record.importedAt)
    ) {
      return false;
    }
    const validHosts =
      record.hosts === "all" ||
      (Array.isArray(record.hosts) &&
        record.hosts.length > 0 &&
        record.hosts.every((h) => typeof h === "string" && cookieImportSite(h) === site));
    if (!validHosts) return false;
    const validHostOnly =
      record.hostOnlyHosts === undefined ||
      (Array.isArray(record.hosts) &&
        Array.isArray(record.hostOnlyHosts) &&
        record.hostOnlyHosts.length > 0 &&
        record.hostOnlyHosts.every((h) => typeof h === "string" && (record.hosts as string[]).includes(h)));
    if (!validHostOnly) return false;
    return (
      Array.isArray(record.cookies) &&
      record.cookies.every((c) => validFingerprint(c) && cookieImportSite(c.d) === site)
    );
  });
}

// One shared file for all partitions. Serializing the complete read/modify/write
// avoids losing another partition's protection when the two imports overlap.
export class RefreshStore {
  private readonly file: string;
  private changes: Promise<void> = Promise.resolve();
  private readonly generations = new Map<string, number>();
  private loaded?: Promise<Records>;

  constructor(dataDirectory: string) {
    this.file = join(dataDirectory, "browser-cookies", "import-records.json");
  }

  guard(partition: string, expectedEpoch: number, currentEpoch: () => number): () => boolean {
    const generation = this.generations.get(partition);
    return () => this.generations.get(partition) === generation && currentEpoch() === expectedEpoch;
  }

  private async load(): Promise<Records> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
      throw error;
    }
    // The gateway must distinguish an empty registry from an unreadable one.
    const data: unknown = JSON.parse(raw);
    if (!object(data) || data.version !== 1 || !object(data.partitions)) {
      throw new Error("Invalid cookie protection registry.");
    }
    const records: Records = new Map();
    for (const [partition, record] of Object.entries(data.partitions)) {
      if (!validRecord(record)) throw new Error("Invalid cookie import record.");
      records.set(partition, record);
    }
    return records;
  }

  private records(): Promise<Records> {
    this.loaded ??= this.load().catch((error) => {
      this.loaded = undefined;
      throw error;
    });
    return this.loaded;
  }

  async read(partition: string): Promise<PartitionImportRecord | undefined> {
    await this.changes;
    return (await this.records()).get(partition);
  }

  async applyObservations(
    partition: string,
    current: () => boolean,
    expected: PartitionImportRecord,
    observations: readonly Omit<SiteObservation, "baseline" | "nowMs">[],
    nowMs: number,
  ): Promise<BrowserCookieRefreshSummary | null> {
    if (!current()) return null;
    const sites = { ...expected.sites };
    let changed = false;
    let verified = false;
    const outcomes = observations.map((observation) => {
      const baseline = expected.sites[observation.site];
      if (!baseline) throw new Error("Unrecorded cookie site.");
      const { outcome, next } = evaluateSite({ ...observation, baseline, nowMs });
      sites[observation.site] = next;
      changed ||= next !== baseline;
      verified ||= outcome.state === "updated" || outcome.state === "renewed" || outcome.state === "upToDate";
      return outcome;
    });
    if (changed || verified) {
      let matched = false;
      await this.update(partition, current, (previous) => {
        // A new import can replace the source without a full profile clear.
        if (previous !== expected) return previous;
        matched = true;
        return { ...expected, sites, lastRefreshedAt: verified ? nowMs : expected.lastRefreshedAt };
      });
      if (!matched || !current()) return null;
    }
    return summarizeSites(outcomes);
  }

  update(
    partition: string,
    current: () => boolean,
    change: (previous?: PartitionImportRecord) => PartitionImportRecord | undefined,
  ): Promise<void> {
    const run = this.changes.then(async () => {
      if (!current()) return;
      const records = await this.records();
      if (!current()) return;
      const previous = records.get(partition);
      const record = change(previous);
      if (record === previous || !current()) return;
      const next = new Map(records);
      if (record) {
        if (!validRecord(record)) throw new Error("Invalid cookie import record.");
        next.set(partition, record);
      } else {
        next.delete(partition);
      }
      const json = JSON.stringify({ version: 1, partitions: Object.fromEntries(next) });
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      if (!current()) return;
      const temp = `${this.file}.${randomUUID()}.tmp`;
      const handle = await open(temp, "wx", 0o600);
      let committed = false;
      try {
        try {
          if (process.platform !== "win32") await handle.chmod(0o600);
          await handle.writeFile(json, "utf8");
        } finally {
          await handle.close();
        }
        // Keep the final epoch check and the commit in one event-loop turn.
        if (!current()) return;
        renameSync(temp, this.file);
        committed = true;
        this.loaded = Promise.resolve(next);
      } finally {
        if (!committed) await unlink(temp);
      }
    });
    this.changes = run.catch(() => {});
    return run;
  }

  clear(partition: string): Promise<void> {
    this.generations.set(partition, (this.generations.get(partition) ?? 0) + 1);
    return this.update(partition, () => true, () => undefined);
  }
}
