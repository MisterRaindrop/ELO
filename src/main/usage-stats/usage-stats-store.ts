import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { setImmediate as yieldToMain } from "node:timers/promises";
import type { UsageProvider, UsageScanErrorCode } from "../../shared/usage-stats";
import type {
  KnownUsageFile,
  UsageFileContext,
  UsageRecordTuple,
  UsageScanResponse,
} from "./usage-scan-protocol";

/** Bump when the scanners' rules change: every source is then read again from the start. */
export const USAGE_CACHE_VERSION = 1;

/** One record file as Moshi last read it, with the usage tuples it holds (strings by index). */
export interface StoredUsageFile {
  p: string;
  a: UsageProvider;
  i: string;
  s: number;
  m: number;
  o: number;
  ev: string;
  e: boolean;
  c: UsageFileContext | null;
  r: UsageRecordTuple[];
  pr: Array<[string, number]>;
}

export interface UsageSourceStatus {
  lastScanAt: number | null;
  partial: boolean;
  error?: { code: UsageScanErrorCode; detail?: string; at: number };
}

interface PersistedSource extends UsageSourceStatus {
  strings: string[];
  files: StoredUsageFile[];
}

const batchSize = 2048;

// Retain the single, backwards-compatible JSON file. Parse large legacy caches
// off-thread, then validate and intern their records in bounded batches.
function parseLargeCache(bytes: Buffer): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require("node:worker_threads");
      parentPort.postMessage(JSON.parse(Buffer.from(workerData.buffer, workerData.byteOffset, workerData.byteLength).toString("utf8")));
    `, { eval: true, workerData: bytes, transferList: [bytes.buffer as ArrayBuffer] });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("Usage cache parser exited without a result")));
  });
}

function finish<T>(steps: Generator<void, T>): T {
  for (;;) {
    const result = steps.next();
    if (result.done) return result.value;
  }
}

async function finishAsync<T>(steps: Generator<void, T>): Promise<T> {
  for (;;) {
    const result = steps.next();
    if (result.done) return result.value;
    await yieldToMain();
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** One machine's records: this Mac ("local") or a host. */
export class UsageSource {
  readonly strings: string[] = [];
  private readonly stringIndex = new Map<string, number>();
  readonly files = new Map<string, StoredUsageFile>();
  /** Per file, its tuples by dedupe key, built when the file is first appended to. */
  private readonly keyed = new WeakMap<StoredUsageFile, Map<string, UsageRecordTuple>>();
  status: UsageSourceStatus = { lastScanAt: null, partial: false };

  intern(value: string): number {
    let index = this.stringIndex.get(value);
    if (index === undefined) {
      index = this.strings.length;
      this.strings.push(value);
      this.stringIndex.set(value, index);
    }
    return index;
  }

  string(index: number): string | null {
    return index >= 0 && index < this.strings.length ? this.strings[index] : null;
  }

  /** What to send the scanner: every known file of the providers being scanned. */
  known(agents: readonly UsageProvider[]): KnownUsageFile[] {
    return [...this.files.values()].filter((file) => agents.includes(file.a))
      .map((file) => [file.p, file.i, file.s, file.m, file.o, file.ev, file.e, file.c]);
  }

  /**
   * Takes in one round's answer to a request that sent `known`. A file read from 0 replaces what
   * was kept for it; a file read from its kept offset adds to it, a repeated Claude turn raising
   * the kept maxima (streamed rows) and a repeated Codex event counting once. Returns whether the
   * round moved anything forward.
   */
  apply(response: UsageScanResponse, known: readonly KnownUsageFile[]): boolean {
    let progressed = false;
    for (const index of response.g) {
      const entry = known[index];
      if (entry && this.files.delete(entry[0])) progressed = true;
    }
    const remap = (index: number): number => {
      const value = index >= 0 ? response.t[index] : undefined;
      return typeof value === "string" ? this.intern(value) : -1;
    };
    for (const entry of response.f) {
      const existing = this.files.get(entry.p);
      if (entry.from !== 0 && (!existing || existing.o !== entry.from || existing.a !== entry.a)) {
        // Read from an offset this cache does not hold: forget the file so the next round starts it over.
        if (existing) this.files.delete(entry.p);
        continue;
      }
      const file: StoredUsageFile = entry.from === 0 || !existing
        ? { p: entry.p, a: entry.a, i: entry.i, s: entry.s, m: entry.m, o: entry.o, ev: entry.ev, e: entry.e, c: entry.c, r: [], pr: [] }
        : existing;
      if (file !== existing) this.files.set(entry.p, file);
      if (entry.o > entry.from || entry.r.length || entry.pr.length) progressed = true;
      Object.assign(file, { i: entry.i, s: entry.s, m: entry.m, o: entry.o, ev: entry.ev, e: entry.e, c: entry.c });
      const byKey = this.keysOf(file);
      for (const raw of entry.r) {
        const tuple = [...raw] as UsageRecordTuple;
        tuple[2] = remap(tuple[2]);
        tuple[3] = remap(tuple[3]);
        tuple[4] = remap(tuple[4]);
        const key = tuple[0];
        const kept = key === null ? undefined : byKey.get(key);
        if (kept) {
          if (file.a === "claude") for (let field = 5; field <= 9; field++) kept[field] = Math.max(kept[field] as number, tuple[field] as number);
          continue;
        }
        file.r.push(tuple);
        if (key !== null) byKey.set(key, tuple);
      }
      for (const [url, at] of entry.pr) if (!file.pr.some(([known]) => known === url)) file.pr.push([url, at]);
    }
    return progressed;
  }

  private keysOf(file: StoredUsageFile): Map<string, UsageRecordTuple> {
    let byKey = this.keyed.get(file);
    if (!byKey) {
      byKey = new Map();
      for (const tuple of file.r) if (tuple[0] !== null && !byKey.has(tuple[0])) byKey.set(tuple[0], tuple);
      this.keyed.set(file, byKey);
    }
    return byKey;
  }

  /** The source as saved: only the strings its files still use. */
  persist(): PersistedSource {
    return finish(this.persistBatches());
  }

  *persistBatches(): Generator<void, PersistedSource> {
    const strings: string[] = [];
    const used = new Map<number, number>();
    const keep = (index: number): number => {
      if (index < 0 || index >= this.strings.length) return -1;
      let next = used.get(index);
      if (next === undefined) {
        next = strings.length;
        strings.push(this.strings[index]);
        used.set(index, next);
      }
      return next;
    };
    const files: StoredUsageFile[] = [];
    let count = 0;
    for (const file of this.files.values()) {
      const rows: UsageRecordTuple[] = [];
      for (const tuple of file.r) {
        const copy = [...tuple] as UsageRecordTuple;
        copy[2] = keep(copy[2]);
        copy[3] = keep(copy[3]);
        copy[4] = keep(copy[4]);
        rows.push(copy);
        if (++count % batchSize === 0) yield;
      }
      files.push({ ...file, r: rows, pr: file.pr.slice() });
      if (++count % batchSize === 0) yield;
    }
    return { ...this.status, strings, files };
  }

  static restore(value: unknown): UsageSource {
    return finish(UsageSource.restoreBatches(value));
  }

  static *restoreBatches(value: unknown): Generator<void, UsageSource> {
    const source = new UsageSource();
    if (!isRecord(value)) return source;
    const strings = Array.isArray(value.strings) ? value.strings : [];
    const remap = new Map<number, number>();
    for (let i = 0; i < strings.length; i++) {
      const item = strings[i];
      if (typeof item === "string") remap.set(i, source.intern(item));
      if ((i + 1) % batchSize === 0) yield;
    }
    const index = (raw: unknown): number => (finite(raw) ? remap.get(raw) : undefined) ?? -1;
    let count = 0;
    const pause = () => ++count % batchSize === 0;
    for (const raw of Array.isArray(value.files) ? value.files : []) {
      if (pause()) yield;
      const file = yield* restoreFile(raw, index, pause);
      if (file) source.files.set(file.p, file);
    }
    source.status = {
      lastScanAt: finite(value.lastScanAt) ? value.lastScanAt : null,
      partial: value.partial === true,
      ...(isRecord(value.error) && typeof value.error.code === "string" && finite(value.error.at)
        ? { error: { code: value.error.code as UsageScanErrorCode, at: value.error.at, ...(typeof value.error.detail === "string" ? { detail: value.error.detail } : {}) } }
        : {}),
    };
    return source;
  }
}

function* restoreFile(raw: unknown, index: (raw: unknown) => number, pause: () => boolean): Generator<void, StoredUsageFile | undefined> {
  if (!isRecord(raw) || typeof raw.p !== "string" || (raw.a !== "claude" && raw.a !== "codex" && raw.a !== "google") || typeof raw.i !== "string"
    || !finite(raw.s) || !finite(raw.m) || !finite(raw.o) || typeof raw.ev !== "string" || !Array.isArray(raw.r)) return undefined;
  const width = raw.a === "claude" ? 10 : 11;
  const tuples: UsageRecordTuple[] = [];
  for (const tuple of raw.r) {
    if (!Array.isArray(tuple) || tuple.length !== width) return undefined;
    if (!(tuple[0] === null || typeof tuple[0] === "string") || !(tuple[1] === null || finite(tuple[1]))) return undefined;
    if (!tuple.slice(5).every(finite)) return undefined;
    const copy = [...tuple] as UsageRecordTuple;
    copy[2] = index(copy[2]);
    copy[3] = index(copy[3]);
    copy[4] = index(copy[4]);
    tuples.push(copy);
    if (pause()) yield;
  }
  const prs = Array.isArray(raw.pr)
    ? raw.pr.filter((item): item is [string, number] => Array.isArray(item) && typeof item[0] === "string" && finite(item[1])).map(([url, at]) => [url, at] as [string, number])
    : [];
  return {
    p: raw.p, a: raw.a, i: raw.i, s: raw.s, m: raw.m, o: raw.o, ev: raw.ev, e: raw.e === true,
    c: isRecord(raw.c) ? raw.c as unknown as UsageFileContext : null, r: tuples, pr: prs,
  };
}

/**
 * The usage cache, one JSON file in Moshi's data directory (next to sidebar-projects.json). It can
 * be deleted at any time: the next scan reads everything again. Nothing here goes into the database.
 */
export class UsageStatsStore {
  readonly filePath: string;
  private sources = new Map<string, UsageSource>();
  private loading?: Promise<void>;
  private writing: Promise<void> = Promise.resolve();

  constructor(options: { dataDirectory: string; fileName?: string }) {
    this.filePath = path.join(options.dataDirectory, options.fileName ?? "usage-stats.json");
  }

  load(): Promise<void> {
    return this.loading ??= this.read();
  }

  private async read(): Promise<void> {
    let parsed: unknown;
    try {
      const bytes = await fs.readFile(this.filePath);
      parsed = bytes.length > 512 * 1024 ? await parseLargeCache(bytes) : JSON.parse(bytes.toString("utf8"));
    } catch {
      return;
    }
    if (!isRecord(parsed) || parsed.version !== USAGE_CACHE_VERSION || !isRecord(parsed.sources)) return;
    for (const [key, value] of Object.entries(parsed.sources)) {
      this.sources.set(key, await finishAsync(UsageSource.restoreBatches(value)));
    }
  }

  source(key: string): UsageSource {
    let source = this.sources.get(key);
    if (!source) {
      source = new UsageSource();
      this.sources.set(key, source);
    }
    return source;
  }

  peek(key: string): UsageSource | undefined {
    return this.sources.get(key);
  }

  /** Forgets the sources not listed (a host removed from Moshi). */
  retain(keys: ReadonlySet<string>): void {
    for (const key of [...this.sources.keys()]) if (!keys.has(key)) this.sources.delete(key);
  }

  // The scan service serializes scans through save(). Encode arrays a batch
  // at a time to bound both main-thread work and temporary string sizes.
  private async *encode(): AsyncGenerator<string> {
    yield '{"version":' + USAGE_CACHE_VERSION + ',"sources":{';
    let firstSource = true;
    for (const [key, source] of this.sources) {
      const { strings, files, ...status } = await finishAsync(source.persistBatches());
      yield (firstSource ? "" : ",") + JSON.stringify(key) + ":" + JSON.stringify(status).slice(0, -1) + ',"strings":[';
      firstSource = false;
      for (let i = 0; i < strings.length; i += batchSize) {
        yield (i ? "," : "") + JSON.stringify(strings.slice(i, i + batchSize)).slice(1, -1);
      }
      yield '],"files":[';
      let chunk = "";
      for (const [index, { r, ...file }] of files.entries()) {
        chunk += (index ? "," : "") + JSON.stringify(file).slice(0, -1) + ',"r":[';
        for (let i = 0; i < r.length; i += batchSize) {
          chunk += (i ? "," : "") + JSON.stringify(r.slice(i, i + batchSize)).slice(1, -1);
          if (chunk.length >= 128 * 1024) { yield chunk; chunk = ""; }
        }
        chunk += "]}";
        if (chunk.length >= 128 * 1024) { yield chunk; chunk = ""; }
      }
      yield chunk + "]}";
    }
    yield "}}";
  }

  save(): Promise<void> {
    const write = async (): Promise<void> => {
      const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
      await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      try {
        await fs.writeFile(temporaryPath, this.encode(), { encoding: "utf8", mode: 0o600 });
        await fs.rename(temporaryPath, this.filePath);
      } catch (error) {
        await fs.unlink(temporaryPath).catch(() => undefined);
        throw error;
      }
    };
    this.writing = this.writing.then(write, write);
    return this.writing;
  }
}
