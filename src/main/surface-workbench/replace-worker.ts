import { Worker } from "node:worker_threads";
import type { SurfaceSearchReplaceRequest } from "../../shared/surface-workbench";

export const MAX_REPLACE_BYTES = 4 * 1024 * 1024;
const FILE_TIMEOUT_MS = 1_500;
const REQUEST_COMPUTE_MS = 15_000;
const OUTPUT_BUDGET = 64 * 1024 * 1024;

interface Replacement {
  count: number;
  base64?: string;
  outputBytes: number;
}

// Static worker body for both Vite and the packaged main bundle. The pattern,
// replacement and file data only cross the structured clone boundary.
const BODY = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const { pattern, flags, replacement, regex, dryRun, maxBytes } = workerData;
const expression = new RegExp(pattern, flags);

// Expand JS replacement tokens against the original line. In particular, $'
// and the prefix token can grow quadratically even with a very simple pattern.
// Stop during expansion instead of materializing an unbounded replacement.
function replaceLine(line, remaining) {
  let text = "", last = 0, matches = 0;
  function append(value) {
    if (text.length + value.length > remaining) throw Error("Replacement exceeds the file output limit");
    text += value;
  }
  for (const match of line.matchAll(expression)) {
    matches++;
    append(line.slice(last, match.index));
    last = match.index + match[0].length;
    if (!regex || !replacement.includes("$")) {
      append(replacement);
      continue;
    }
    const tokens = match.groups
      ? /\$(?:[$&'\x60]|<([^>]*)>|([0-9]{1,2}))/gu
      : /\$(?:[$&'\x60]|()([0-9]{1,2}))/gu;
    let cursor = 0;
    for (const token of replacement.matchAll(tokens)) {
      append(replacement.slice(cursor, token.index));
      cursor = token.index + token[0].length;
      switch (token[0][1]) {
        case "$": append("$"); break;
        case "&": append(match[0]); break;
        case "'": append(line.slice(last)); break;
        case "\x60": append(line.slice(0, match.index)); break;
        case "<": append(match.groups[token[1]] ?? ""); break;
        default: {
          const index = Number(token[2]);
          const first = Number(token[2][0]);
          if (index > 0 && index < match.length) append(match[index] ?? "");
          else if (first > 0 && first < match.length) append((match[first] ?? "") + token[2][1]);
          else append(token[0]);
        }
      }
    }
    append(replacement.slice(cursor));
  }
  append(line.slice(last));
  return { text, count: text === line ? 0 : matches };
}

function replace({ bytes, selected, budget }) {
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
  let output = "", start = 0, lineNumber = 1, count = 0;
  do {
    const end = input.indexOf("\n", start);
    const stop = end < 0 ? input.length : end > start && input[end - 1] === "\r" ? end - 1 : end;
    const line = input.slice(start, stop);
    if (!selected || selected.has(lineNumber)) {
      const result = replaceLine(line, maxBytes - output.length);
      output += result.text;
      count += result.count;
    } else output += line;
    if (end < 0) break;
    output += input.slice(stop, end + 1);
    start = end + 1;
    lineNumber++;
  } while (start < input.length);
  if (!count) return { count, outputBytes: 0 };
  const outputBytes = Buffer.byteLength(output);
  if (outputBytes > maxBytes || outputBytes > budget) throw Error("Replacement exceeds the output limit");
  return { count, outputBytes, base64: dryRun ? undefined : Buffer.from(output).toString("base64") };
}

parentPort.on("message", message => {
  if (message === null) return parentPort.postMessage({ count: 0, outputBytes: 0 });
  try { parentPort.postMessage(replace(message)); }
  catch (error) { parentPort.postMessage({ error: String(error.message) }); }
});
`;

/** One reusable worker per sequential replace operation. Network time is not charged. */
export class ReplaceWorker {
  private worker?: Worker;
  private remainingMs = REQUEST_COMPUTE_MS;
  private budget = OUTPUT_BUDGET;
  private failure?: Error;

  constructor(private readonly request: SurfaceSearchReplaceRequest) {
    if (request.query.length > 16_384 || request.replacement.length > MAX_REPLACE_BYTES) {
      throw new Error("Search pattern or replacement is too large");
    }
  }

  get stopped(): boolean {
    return !!this.failure;
  }

  async validate(): Promise<void> {
    if (this.request.regex) await this.compute(null);
  }

  replace(bytes: Buffer, selected?: Set<number>): Promise<Replacement> {
    return this.compute({ bytes, selected, budget: this.budget });
  }

  private async compute(input: { bytes: Buffer; selected?: Set<number>; budget: number } | null): Promise<Replacement> {
    if (this.remainingMs <= 0) this.failure = new Error("Replacement timed out. Simplify the search expression.");
    if (this.failure) throw this.failure;
    const started = performance.now();
    const worker = this.worker ??= this.start();
    try {
      const result = await new Promise<Replacement>((resolve, reject) => {
        const timeout = setTimeout(() => {
          done();
          this.failure = new Error("Replacement timed out. Simplify the search expression.");
          this.close();
          reject(this.failure);
        }, Math.min(FILE_TIMEOUT_MS, this.remainingMs));
        const done = () => {
          clearTimeout(timeout);
          worker.off("message", message);
          worker.off("error", failed);
          worker.off("exit", exited);
        };
        const message = (value: Replacement & { error?: string }) => {
          done();
          if (value.error) reject(new Error(value.error));
          else resolve(value);
        };
        const failed = (error: Error) => {
          this.failure = error;
          done();
          reject(error);
        };
        const exited = () => failed(this.failure ?? new Error("Replacement worker exited unexpectedly"));
        worker.once("message", message);
        worker.once("error", failed);
        worker.once("exit", exited);
        try { worker.postMessage(input); } catch (error) {
          done();
          reject(error);
        }
      });
      this.budget -= result.outputBytes;
      return result;
    } finally {
      this.remainingMs -= performance.now() - started;
    }
  }

  close(): void {
    void this.worker?.terminate();
    this.worker = undefined;
  }

  private start(): Worker {
    const { query, regex, wholeWord, caseSensitive, replacement, dryRun } = this.request;
    const source = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const word = "[\\p{L}\\p{M}\\p{N}\\p{Pc}]";
    const pattern = wholeWord ? `(?<!${word})(?:${source})(?!${word})` : source;
    const worker = new Worker(BODY, {
      eval: true,
      workerData: { pattern, flags: caseSensitive ? "gu" : "giu", regex, replacement, dryRun, maxBytes: MAX_REPLACE_BYTES },
      resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16 },
    });
    // An idle worker may exit while the next file is still being read.
    worker.on("error", error => { this.failure = error; });
    return worker;
  }
}
