import { mkdtemp, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { gunzipSync, gzipSync } from "node:zlib";
import type { RawRecord } from "../raw-api";
import { appendRecords, compact, iterRecords, readRecords } from "./rawfiles";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});

let dir: string;
const record = (text: string, line: number): RawRecord => ({ ts: line, role: "user", text, source: { path: "/t.jsonl", line } });

beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "kb-gz-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it("appends gzip members and reads them back as one stream", async () => {
  const file = join(dir, "s.jsonl.gz");
  let size = await appendRecords(file, [record("一", 1), record("二", 2)], 0);
  size = await appendRecords(file, [record("三", 3)], size);
  expect((await stat(file)).size).toBe(size);
  expect((await readRecords(file, size)).map((item) => item.text)).toEqual(["一", "二", "三"]);
});

it("cuts off a member written by a pass that never committed", async () => {
  const file = join(dir, "s.jsonl.gz");
  const committed = await appendRecords(file, [record("一", 1)], 0);
  // A pass appended a member, then died before recording the new size.
  await appendRecords(file, [record("丢失", 2)], committed);
  expect((await readRecords(file, committed)).map((item) => item.text)).toEqual(["一"]);
  const size = await appendRecords(file, [record("二", 2)], committed);
  expect((await readRecords(file)).map((item) => item.text)).toEqual(["一", "二"]);
  expect((await stat(file)).size).toBe(size);
});

it("preserves the committed EOF and permits a retry after serialization fails mid-member", async () => {
  const file = join(dir, "broken-append.gz");
  const original = record("committed", 1);
  const size = await appendRecords(file, [original], 0);
  const cyclic = Object.assign(record("invalid", 3), { cycle: {} });
  cyclic.cycle = cyclic;
  await expect(appendRecords(file, [record("large".repeat(100_000), 2), cyclic], size)).rejects.toThrow();
  expect((await stat(file)).size).toBe(size);
  expect(await readRecords(file)).toEqual([original]);
  const retried = record("retried", 2);
  const end = await appendRecords(file, [retried], size);
  expect(await readRecords(file, end)).toEqual([original, retried]);
});

it("compacts members into one smaller member, and a stale larger size stays harmless", async () => {
  const file = join(dir, "s.jsonl.gz");
  let size = 0;
  for (let index = 0; index < 20; index += 1) size = await appendRecords(file, [record(`记录 ${index} ${"重复内容".repeat(20)}`, index)], size);
  const compacted = await compact(file, size);
  expect(compacted).toBeLessThan(size);
  expect((await readRecords(file, compacted))).toHaveLength(20);
  // A crash between the rename and recording the new size leaves the old, larger size recorded.
  const after = await appendRecords(file, [record("新", 99)], size);
  expect((await stat(file)).size).toBe(after);
  expect((await readRecords(file, after)).map((item) => item.text).slice(-1)).toEqual(["新"]);
  expect(await readRecords(file, after)).toHaveLength(21);
});

it.each(["EINVAL", "EPERM", "EISDIR"])("keeps the compacted file when directory fsync is unsupported (%s)", async (code) => {
  const file = join(dir, "s.jsonl.gz");
  const data = record("重复内容".repeat(100), 1);
  const first = await appendRecords(file, [data], 0);
  const committed = await appendRecords(file, [data], first);
  const sync = vi.fn(async () => {
    expect((await stat(file)).size).toBeLessThan(committed);
    throw Object.assign(new Error("directory fsync unsupported"), { code });
  });
  const close = vi.fn(async () => undefined);
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const mock = vi.mocked(open).mockImplementation(async (...args) => {
    if (args[0] !== dir) return actual.open(...args);
    return { sync, close } as unknown as Awaited<ReturnType<typeof open>>;
  });
  try {
    const size = await compact(file, committed);
    expect(mock).toHaveBeenCalledWith(dir, "r");
    expect(sync).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(await readRecords(file, size)).toEqual([data, data]);
  } finally {
    mock.mockReset();
  }
});

it("streams CRLF and skips damaged lines while compaction preserves all committed bytes", async () => {
  const file = join(dir, "s.jsonl.gz");
  const small = record("  CJK 原文 🐾", 1);
  const long = record("UTF-8 🦊".repeat(5000), 2);
  const first = Buffer.from(`${JSON.stringify(small)}\r\n损坏\r行\r\n`);
  const second = Buffer.from(JSON.stringify(long));
  const packed = [gzipSync(first, { level: 0 }), gzipSync(second, { level: 0 })];
  const committed = packed[0].length + packed[1].length;
  await writeFile(file, Buffer.concat([...packed, gzipSync(JSON.stringify(record("uncommitted", 3)))]));
  expect(await readRecords(file, committed)).toEqual([small, long]);
  const compacted = await compact(file, committed);
  expect(compacted).toBeLessThan(committed);
  expect(gunzipSync(await readFile(file))).toEqual(Buffer.concat([first, second]));
  const renamed = join(dir, "moved.jsonl.gz");
  for await (const item of iterRecords(file, compacted)) {
    expect(item).toEqual(small);
    break;
  }
  await rename(file, renamed);
  expect(await readRecords(renamed)).toEqual([small, long]);
});

it("skips oversized lines and resumes at the next LF, even across gzip members", async () => {
  const file = join(dir, "s.jsonl.gz");
  const first = record("起始", 1);
  const boundary = record("界限🦊", 2);
  const last = record("结束", 3);
  const justOver = { ...boundary, text: `${boundary.text}x` };
  const long = JSON.stringify(record("x".repeat(80_000), 4));
  const maxLineBytes = Buffer.byteLength(JSON.stringify(boundary));
  const members = [
    [JSON.stringify(first), JSON.stringify(justOver), JSON.stringify(boundary), long.slice(0, 40_000)].join("\n"),
    `${long.slice(40_000)}\n${JSON.stringify(last)}\n${long}`,
  ].map((content) => gzipSync(content));
  await writeFile(file, Buffer.concat(members));

  const records: RawRecord[] = [];
  for await (const item of iterRecords(file, undefined, { maxLineBytes })) records.push(item);
  expect(records).toEqual([first, boundary, last]);
});

it("reports a torn gzip member and removes its unfinished compaction file", async () => {
  const file = join(dir, "torn.jsonl.gz");
  const bytes = gzipSync(JSON.stringify(record("payload", 1))).subarray(0, -5);
  await writeFile(file, bytes);
  await expect(readRecords(file)).rejects.toMatchObject({ code: "Z_BUF_ERROR" });
  await expect(compact(file, bytes.length)).rejects.toMatchObject({ code: "Z_BUF_ERROR" });
  await expect(stat(`${file}.tmp`)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(file)).toEqual(bytes);
});
