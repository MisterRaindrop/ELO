// Newline-delimited JSON from an Agent's stdout (Claude Code's stream-json, Codex's app-server).
// A line may arrive split over any number of chunks, even inside a UTF-8 character; each line is
// decoded only once it is complete (a newline byte never occurs inside a multi-byte character).
// One line longer than the limit is skipped up to its newline and reported, so a runaway frame
// costs at most `maxLineBytes` of memory instead of growing without bound.

export type FramedLine =
  | { kind: "frame"; value: Record<string, unknown>; line: string }
  /** A complete line that is not a JSON object; `text` is its start, for a notice. */
  | { kind: "malformed"; text: string }
  /** A line longer than the limit, skipped. */
  | { kind: "oversized"; bytes: number };

/** Long enough for a frame carrying pasted images or a large tool result. */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MALFORMED_PREVIEW = 200;

export class JsonLineFramer {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  /** Bytes of an oversized line skipped so far; -1 when not skipping. */
  private skipped = -1;

  constructor(
    private readonly onLine: (line: FramedLine) => void,
    private readonly maxLineBytes = MAX_FRAME_BYTES,
  ) {}

  push(chunk: Buffer | string): void {
    const data = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    let start = 0;
    while (start < data.length) {
      const newline = data.indexOf(0x0a, start);
      if (newline === -1) {
        this.keep(data.subarray(start));
        return;
      }
      this.keep(data.subarray(start, newline));
      this.finishLine();
      start = newline + 1;
    }
  }

  /** The stream ended: a last line without a newline still counts. */
  end(): void {
    if (this.pendingBytes > 0 || this.skipped >= 0) this.finishLine();
  }

  private keep(part: Buffer): void {
    if (part.length === 0) return;
    if (this.skipped >= 0) {
      this.skipped += part.length;
      return;
    }
    if (this.pendingBytes + part.length > this.maxLineBytes) {
      this.skipped = this.pendingBytes + part.length;
      this.pending = [];
      this.pendingBytes = 0;
      return;
    }
    // Copied: the caller may reuse the chunk's memory.
    this.pending.push(Buffer.from(part));
    this.pendingBytes += part.length;
  }

  private finishLine(): void {
    if (this.skipped >= 0) {
      const bytes = this.skipped;
      this.skipped = -1;
      this.onLine({ kind: "oversized", bytes });
      return;
    }
    const raw = this.pending.length === 1 ? this.pending[0] : Buffer.concat(this.pending, this.pendingBytes);
    this.pending = [];
    this.pendingBytes = 0;
    const line = raw.toString("utf8").replace(/\r$/u, "");
    if (!line.trim()) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      this.onLine({ kind: "malformed", text: line.slice(0, MALFORMED_PREVIEW) });
      return;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      this.onLine({ kind: "malformed", text: line.slice(0, MALFORMED_PREVIEW) });
      return;
    }
    this.onLine({ kind: "frame", value: value as Record<string, unknown>, line });
  }
}
