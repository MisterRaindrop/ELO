import { fork } from "node:child_process";
import { createReadStream } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGunzip, gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { RawRecord } from "../raw-api";
import { createKnowledgeWorker } from "../worker";
import { clipMiddle } from "./clip";
import { createFakeHost } from "./fake-host";
import { createRawLayer, type RawLayer } from "./raw-layer";
import { iterRecords } from "./rawfiles";
import { RawStore } from "./store";
import { summarizeRecords } from "./summarize";

const id = "local/claude/stream";
const rawPath = "raw/local/claude/stream.jsonl.gz";
const MiB = 1024 * 1024;
let directory: string;
let raw: RawLayer | undefined;

beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "kb-streaming-")); });
afterEach(async () => {
  raw?.close();
  raw = undefined;
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

function record(index: number, text: string, fields: Partial<RawRecord> = {}): RawRecord {
  return { ts: index, role: index % 3 ? "user" : "assistant", text, source: { path: "/test.jsonl", line: index }, ...fields };
}

async function seed(bytes: number, count: number): Promise<RawLayer> {
  const store = new RawStore(join(directory, "index.sqlite"));
  store.insertSession({ id, host_id: "local", agent: "claude", agent_session_id: "stream", raw_path: rawPath, updated_at: 0 });
  store.updateSession(id, { record_count: count, raw_bytes: bytes });
  store.close();
  raw = await createRawLayer(createFakeHost({ dataDir: directory, homes: {} }));
  return raw;
}

// The previous implementation, including when it checks truncation and how it alternates sides.
function legacyExcerpt(all: RawRecord[], aroundIndex?: number, max = 20_000) {
  const maxChars = Math.max(200, max);
  if (!all.length) return { records: [], truncated: false };
  const size = (item: RawRecord) => item.text.length + (item.command?.length ?? 0) + (item.path?.length ?? 0) + 40;
  const center = aroundIndex === undefined ? 0 : Math.max(0, Math.min(all.length - 1, Math.floor(aroundIndex)));
  let start = center;
  let end = center + 1;
  let used = size(all[center]);
  const first = used > maxChars ? { ...all[center], text: clipMiddle(all[center].text, maxChars, Math.floor(maxChars / 2) - 40) } : all[center];
  if (used > maxChars) used = maxChars;
  let preferAfter = aroundIndex === undefined;
  for (;;) {
    const canBefore = start > 0 && used + size(all[start - 1]) <= maxChars;
    const canAfter = end < all.length && used + size(all[end]) <= maxChars;
    if (!canBefore && !canAfter) break;
    if (canAfter && (preferAfter || !canBefore)) { used += size(all[end]); end += 1; }
    else { start -= 1; used += size(all[start]); }
    if (aroundIndex !== undefined) preferAfter = !preferAfter;
  }
  const records = all.slice(start, end);
  records[center - start] = first;
  return { records, truncated: start > 0 || end < all.length || first !== all[center] };
}

function legacySummary(records: RawRecord[], max = 24_000, sample: () => void = () => undefined) {
  const whole = records.filter((item) => !item.subagent && (item.role === "user" || item.role === "assistant") && item.text.trim())
    .map(({ role, text }) => `${role === "user" ? "User" : "Assistant"}: ${text.trim()}`).join("\n\n");
  sample();
  const half = Math.floor((max - 40) / 2);
  const conversation = whole.length <= max ? whole : `${whole.slice(0, half)}\n\n… (${whole.length - half * 2} characters omitted) …\n\n${whole.slice(-half)}`;
  const commands: string[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const item = records[index];
    if (item.role !== "tool_call" || !item.command) continue;
    const result = records.slice(index + 1, index + 4).find((next) => next.role === "tool_result");
    if (result && (result.isError || (result.exitCode !== undefined && result.exitCode !== 0))) continue;
    const command = item.command.length > 300 ? `${item.command.slice(0, 300)}…` : item.command;
    if (!commands.includes(command)) commands.push(command);
  }
  return { conversation, commands: commands.slice(-40) };
}

async function legacyRead(file: string, bytes: number, sample: () => void = () => undefined): Promise<RawRecord[]> {
  const chunks: Buffer[] = [];
  const unzip = createGunzip().on("data", (chunk: Buffer) => chunks.push(chunk));
  await pipeline(createReadStream(file, { start: 0, end: bytes - 1 }), unzip);
  const data = Buffer.concat(chunks);
  sample();
  const records: RawRecord[] = [];
  for (const line of data.toString("utf8").split("\n")) {
    if (!line) continue;
    try { records.push(JSON.parse(line) as RawRecord); } catch { /* Skip damaged JSON. */ }
  }
  sample();
  return records;
}

async function writeLargeFixture(file: string): Promise<{ bytes: number; count: number }> {
  let bytes = 0;
  let count = 0;
  // Uncompressed members keep the fixture around 23.6 MiB on disk as well as after inflation.
  for (let member = 0; member < 96; member += 1) {
    const records = Array.from({ length: 50 }, (_, index) => {
      const line = count++;
      const text = `片段🦊 ${line} ${"x".repeat(4752 + (index % 17) * 38)} 🐾`;
      if (index === 0 || index === 5) return record(line, text, { role: "tool_call", command: `make ${index === 0 ? member : "same"}` });
      if (index === 3) return record(line, text, { role: "tool_result", exitCode: member % 2 ? 0 : 1 });
      return record(line, text, index === 6 ? { subagent: "sub" } : {});
    });
    const chunk = gzipSync(`${records.map((item) => JSON.stringify(item)).join("\r\n")}\r\ninvalid\rjson\n`, { level: 0 });
    await appendFile(file, chunk);
    bytes += chunk.length;
  }
  await appendFile(file, gzipSync(`${JSON.stringify(record(count, "uncommitted"))}\n`));
  return { bytes, count };
}

type Sample = { heapUsed: number; arrayBuffers: number };
async function observe<T>(task: (sample: () => void) => Promise<T>) {
  const gc = globalThis.gc;
  if (typeof gc !== "function") throw new Error("Memory measurements require --expose-gc");
  const collect = () => gc({ type: "major", execution: "async" });
  await collect();
  await collect();
  const before = process.memoryUsage();
  const peak: Sample = { heapUsed: before.heapUsed, arrayBuffers: before.arrayBuffers };
  const sample = () => {
    const usage = process.memoryUsage();
    peak.heapUsed = Math.max(peak.heapUsed, usage.heapUsed);
    peak.arrayBuffers = Math.max(peak.arrayBuffers, usage.arrayBuffers);
  };
  const timer = setInterval(sample, 5);
  const started = performance.now();
  const result = await task(sample).finally(() => clearInterval(timer));
  sample();
  const ms = performance.now() - started;
  await collect();
  await collect();
  const after = process.memoryUsage();
  return { result, metrics: { before, peak, after, ms } };
}

const memoryTest = "matches legacy excerpts and summaries with lower memory peaks on a 23.6 MiB gzip session";

async function rerunWithGc(resultFile: string, testName = memoryTest): Promise<void> {
  const require = createRequire(import.meta.url);
  const vitest = join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");
  // Vitest supplies separate execArgv to its pool, so enable GC in that worker too.
  const child = fork(vitest, ["run", "--configLoader", "runner", fileURLToPath(import.meta.url), "-t", testName, "--pool=forks", "--execArgv=--expose-gc"], {
    execPath: process.execPath,
    execArgv: ["--expose-gc"],
    env: { ...process.env, MOSHI_STREAMING_GC_RESULT: resultFile },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    timeout: 40_000,
  });
  let output = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Memory test subprocess exited with ${code ?? signal}\n${output}`));
    });
  });
}

it(memoryTest, async () => {
  const childResult = process.env.MOSHI_STREAMING_GC_RESULT;
  if (typeof globalThis.gc !== "function") {
    if (childResult) throw new Error("Memory test subprocess did not expose GC");
    const resultFile = join(directory, "memory.json");
    await rerunWithGc(resultFile);
    console.info(await readFile(resultFile, "utf8"));
    return;
  }
  const file = join(directory, rawPath);
  await mkdir(dirname(file), { recursive: true });
  const { bytes, count } = await writeLargeFixture(file);
  expect(bytes / MiB).toBeCloseTo(23.6, 1);
  const layer = await seed(bytes, count);
  const indices = [undefined, 0, 2400, count + 20];
  const legacy = await observe(async (sample) => {
    const all = await legacyRead(file, bytes, sample);
    expect(all).toHaveLength(count);
    return JSON.stringify({
      excerpts: indices.map((center) => JSON.stringify(legacyExcerpt(all, center, 20_000))),
      summary: legacySummary(all, 24_000, sample),
    });
  });
  const streaming = await observe(async () => {
    const excerpts = [];
    for (const aroundIndex of indices) excerpts.push(JSON.stringify(await layer.readSession(id, { aroundIndex })));
    return JSON.stringify({ excerpts, summary: await summarizeRecords(iterRecords(file, bytes)) });
  });
  expect(streaming.result).toEqual(legacy.result);
  const stats = (metrics: typeof legacy.metrics) => {
    const samples = [metrics.before, metrics.peak, metrics.after];
    return {
      ms: Number(metrics.ms.toFixed(1)),
      heapUsedMiB: samples.map((value) => Number((value.heapUsed / MiB).toFixed(2))),
      arrayBuffersMiB: samples.map((value) => Number((value.arrayBuffers / MiB).toFixed(2))),
    };
  };
  expect(streaming.metrics.peak.heapUsed - streaming.metrics.before.heapUsed).toBeLessThan(legacy.metrics.peak.heapUsed - legacy.metrics.before.heapUsed);
  expect(streaming.metrics.peak.arrayBuffers - streaming.metrics.before.arrayBuffers).toBeLessThan(legacy.metrics.peak.arrayBuffers - legacy.metrics.before.arrayBuffers);
  const metrics = JSON.stringify({ gzipMiB: bytes / MiB, legacy: stats(legacy.metrics), streaming: stats(streaming.metrics) });
  if (childResult) await writeFile(childResult, metrics);
  else console.info(metrics);
}, 45_000);

const documentMemoryTest = "reads a late document page with at least tenfold lower memory peaks";
it(documentMemoryTest, async () => {
  const resultFile = process.env.MOSHI_STREAMING_GC_RESULT;
  if (typeof globalThis.gc !== "function") {
    if (resultFile) throw new Error("Document memory test subprocess did not expose GC");
    const file = join(directory, "document-memory.json");
    await rerunWithGc(file, documentMemoryTest);
    console.info(await readFile(file, "utf8"));
    return;
  }
  const file = join(directory, "large.md");
  const block = Buffer.alloc(MiB, "x");
  const total = 24 * MiB;
  for (let offset = 0; offset < total; offset += block.length) await appendFile(file, block);
  const store = new RawStore(join(directory, "index.sqlite"));
  store.saveDocument({ id: "doc", session_id: null, sourceHostId: "local", origin: "saved", name: "large.md",
    rel_path: "large.md", source_path: null, size: total, created_at: 1, updated_at: 1 });
  store.close();
  const host = createFakeHost({ dataDir: directory, homes: {} });
  raw = await createRawLayer(host);
  const worker = createKnowledgeWorker(host, raw);
  const offset = total - 128 * 1024;
  const legacy = await observe(async (sample) => {
    const bytes = Buffer.from(await readFile(file, "utf8"));
    sample();
    return bytes.toString("utf8", offset);
  });
  const ranged = await observe(async (sample) => {
    const page = await worker.handlePanelRequest("document.get", { id: "doc", offsetBytes: offset });
    sample();
    return page;
  });
  expect(ranged.result).toEqual({ document: { name: "large.md", content: legacy.result }, offsetBytes: offset, nextOffsetBytes: null, totalBytes: total });
  const delta = (metrics: typeof legacy.metrics, key: keyof Sample) => metrics.peak[key] - metrics.before[key];
  for (const key of ["heapUsed", "arrayBuffers"] as const) {
    expect(delta(ranged.metrics, key)).toBeLessThan(delta(legacy.metrics, key) / 10);
  }
  const peakMiB = (metrics: typeof legacy.metrics) => ({
    heap: delta(metrics, "heapUsed") / MiB, arrayBuffers: delta(metrics, "arrayBuffers") / MiB,
  });
  const report = JSON.stringify({ documentMiB: total / MiB, legacyPeakDeltaMiB: peakMiB(legacy.metrics), pagePeakDeltaMiB: peakMiB(ranged.metrics) });
  if (resultFile) await writeFile(resultFile, report);
  else console.info(report);
  await worker.dispose();
}, 45_000);

it("preserves alternating windows and UTF-16 truncation at short and oversized records", async () => {
  const file = join(directory, rawPath);
  await mkdir(dirname(file), { recursive: true });
  const all = ["A", "小".repeat(30), "  🐾".repeat(24), "", "成".repeat(255), "B", "见", "中🐾文", " ", " C "]
    .map((text, index) => record(index, text, index === 4 ? { command: "m".repeat(400) } : {}));
  const gzip = gzipSync(all.map((item) => JSON.stringify(item)).join("\n"));
  await appendFile(file, gzip);
  const layer = await seed(gzip.length, all.length);
  for (const aroundIndex of [undefined, -30, ...all.map((_item, index) => index), 2.9, 10_000]) {
    for (const maxChars of [200, 256, 800, 9999]) {
      expect(await layer.readSession(id, { aroundIndex, maxChars })).toEqual(legacyExcerpt(all, aroundIndex, maxChars));
    }
  }
  for (const maxChars of [40, 41, 42, 79, 80, 200, 9999]) {
    expect(await summarizeRecords(iterRecords(file, gzip.length), maxChars)).toEqual(legacySummary(all, maxChars));
  }
});

it("deduplicates recent successful commands and forgets the oldest ones after 4096 distinct commands", async () => {
  const commands = ["make first", ...Array.from({ length: 4096 }, (_, index) => `make target-${index}`), "make first", "make target-4095"];
  const records = commands.map((command, index) => record(index, "", { role: "tool_call", command }));
  expect((await summarizeRecords(records, 24_000, 3)).commands).toEqual(["make target-4094", "make target-4095", "make first"]);
});
