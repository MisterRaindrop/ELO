// raw/<host>/<agent>/<session>.jsonl.gz: one JSON RawRecord per line.
//
// Each collection pass appends one gzip member holding that pass's new records (gzip allows
// concatenated members; gunzip/zcat and zlib read them as one stream). Appending costs only the new
// data, which matters for sessions that grow over days; rewriting the whole file every 10 minutes
// would not. When a session ends, its members are merged into one for better compression.
//
// The caller records the file size after each append. A file longer than that (a pass that died
// between writing the member and committing the index) is cut back first, so the gz file and the
// index's record numbers never drift apart.

import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, rename, rm, stat, truncate } from "node:fs/promises";
import { dirname } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import type { RawRecord } from "../raw-api";

const MAX_RECORD_BYTES = 64 * 1024 * 1024;
const MAX_INFLATED_BYTES = 64 * 1024 * 1024 * 1024;

function* jsonLines(records: RawRecord[]): Generator<string> {
  let chunk = "";
  for (const record of records) {
    chunk += `${JSON.stringify(record)}\n`;
    if (chunk.length >= 32 * 1024) {
      yield chunk;
      chunk = "";
    }
  }
  if (chunk) yield chunk;
}

export async function appendRecords(file: string, records: RawRecord[], committedBytes: number): Promise<number> {
  await mkdir(dirname(file), { recursive: true });
  const current = await fileSize(file);
  if (current > committedBytes) await truncate(file, committedBytes);
  const base = Math.min(current, committedBytes);
  if (!records.length) return base;
  const output = createWriteStream(file, { flags: "a", flush: true });
  const closed = new Promise<void>((resolve) => output.once("close", resolve));
  try {
    await pipeline(jsonLines(records), createGzip(), output);
  } catch (error) {
    // A source error can settle pipeline while the gzip header is still being written.
    await closed;
    if (await fileSize(file) > base) await truncate(file, base);
    throw error;
  }
  return base + output.bytesWritten;
}

/** All records of a session file, in order; `committedBytes` bounds what is read. */
export async function readRecords(file: string, committedBytes?: number): Promise<RawRecord[]> {
  const records: RawRecord[] = [];
  for await (const record of iterRecords(file, committedBytes)) records.push(record);
  return records;
}

function parseRecord(line: Buffer): RawRecord | undefined {
  if (!line.length) return undefined;
  try { return JSON.parse(line.toString("utf8")) as RawRecord; } catch { return undefined; }
}

/** Reads concatenated gzip members and skips malformed or oversized lines, up to the committed EOF. */
export async function* iterRecords(
  file: string,
  committedBytes?: number,
  { maxLineBytes = MAX_RECORD_BYTES }: { maxLineBytes?: number } = {},
): AsyncGenerator<RawRecord> {
  if (committedBytes !== undefined && committedBytes <= 0) return;
  const handle = await open(file, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!handle) return;
  try {
    const { size } = await handle.stat();
    const bytes = Math.min(size, committedBytes ?? size);
    if (bytes <= 0) return;
    const source = handle.createReadStream({ start: 0, end: bytes - 1, autoClose: false });
    const inflated = createGunzip();
    const completed = pipeline(source, inflated).catch((error: unknown) => error);
    try {
      let totalBytes = 0;
      let lineBytes = 0;
      const fragments: Buffer[] = [];
      for await (const chunk of inflated as AsyncIterable<Buffer>) {
        totalBytes += chunk.length;
        if (totalBytes > MAX_INFLATED_BYTES) throw new Error("The decompressed session record exceeds the size limit");
        let start = 0;
        while (start < chunk.length) {
          const newline = chunk.indexOf(10, start);
          const end = newline === -1 ? chunk.length : newline;
          lineBytes += end - start;
          if (lineBytes > maxLineBytes) {
            // Keep counting through the next LF without retaining any more of this line.
            fragments.length = 0;
          } else if (newline === -1) {
            fragments.push(chunk.subarray(start));
          } else {
            const suffix = chunk.subarray(start, end);
            const line = fragments.length ? Buffer.concat([...fragments, suffix], lineBytes) : suffix;
            fragments.length = 0;
            const record = parseRecord(line);
            if (record !== undefined) yield record;
          }
          if (newline === -1) break;
          lineBytes = 0;
          start = newline + 1;
        }
      }
      const error = await completed;
      if (error) throw error;
      if (fragments.length) {
        const record = parseRecord(Buffer.concat(fragments, lineBytes));
        if (record !== undefined) yield record;
      }
    } finally {
      inflated.destroy();
      await completed;
    }
  } finally {
    await handle.close();
  }
}

/**
 * Merges a multi-member file into one member; returns the new size. Only done when the result is
 * smaller, so a size recorded before a crash can never be shorter than the file and cut it.
 */
export async function compact(file: string, committedBytes: number): Promise<number> {
  const bytes = Math.min(await fileSize(file), committedBytes);
  if (bytes <= 0) return committedBytes;
  const temp = `${file}.tmp`;
  try {
    await pipeline(createReadStream(file, { start: 0, end: bytes - 1 }), createGunzip(), createGzip(), createWriteStream(temp));
    const handle = await open(temp, "r+");
    let size: number;
    try {
      size = (await handle.stat()).size;
      if (size >= committedBytes) return committedBytes;
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
    try {
      const directory = await open(dirname(file), "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EINVAL" && code !== "EPERM" && code !== "EISDIR") throw error;
    }
    return size;
  } finally {
    await rm(temp, { force: true });
  }
}

export async function removeFile(file: string): Promise<void> {
  await rm(file, { force: true });
}

export async function fileSize(file: string): Promise<number> {
  try {
    return (await stat(file)).size;
  } catch {
    return 0;
  }
}
