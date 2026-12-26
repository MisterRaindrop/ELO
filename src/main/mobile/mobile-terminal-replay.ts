export const TERMINAL_RING_BYTES = 2_000_000;
export const TERMINAL_RELAY_POLL_BYTES = 64 * 1024;
export const TERMINAL_DIRECT_FRAME_BYTES = 128 * 1024;
export const TERMINAL_RELAY_FRAME_BYTES = 32 * 1024;

export const jsonStringBytes = (data: string): number => Buffer.byteLength(JSON.stringify(data));

// Match JSON.stringify's UTF-8 cost for one code point, excluding the surrounding quotes.
export function jsonCodePointBytes(codePoint: number): number {
  if (codePoint < 0x20) return codePoint === 0x08 || codePoint === 0x09 || codePoint === 0x0a
    || codePoint === 0x0c || codePoint === 0x0d ? 2 : 6;
  if (codePoint < 0x80) return codePoint === 0x22 || codePoint === 0x5c ? 2 : 1;
  if (codePoint < 0x800) return 2;
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return 6; // An unpaired surrogate is escaped.
  return codePoint <= 0xffff ? 3 : 4;
}

function splitTerminalOutput(data: string, bytes: number, relay: boolean): string[] {
  const rawLimit = relay ? TERMINAL_RELAY_FRAME_BYTES : TERMINAL_DIRECT_FRAME_BYTES;
  if (bytes <= rawLimit && (!relay || bytes * 6 + 2 <= TERMINAL_RELAY_POLL_BYTES
    || jsonStringBytes(data) <= TERMINAL_RELAY_POLL_BYTES)) return [data];
  const parts: string[] = [];
  let start = 0, offset = 0, rawBytes = 0, jsonBytes = 2;
  for (const character of data) {
    const rawSize = Buffer.byteLength(character);
    const jsonSize = relay ? jsonCodePointBytes(character.codePointAt(0)!) : 0;
    if (rawBytes + rawSize > rawLimit || jsonBytes + jsonSize > TERMINAL_RELAY_POLL_BYTES) {
      parts.push(data.slice(start, offset));
      start = offset;
      rawBytes = 0;
      jsonBytes = 2;
    }
    rawBytes += rawSize;
    jsonBytes += jsonSize;
    offset += character.length;
  }
  parts.push(data.slice(start));
  return parts;
}

// A packed block fits even the smallest data frame, including worst-case JSON
// escaping. Offsets retain every cursor, including those already sent to a phone.
const PACKED_BYTES = 4096;
const PACKED_WRITES = 512;
const MAX_BLOCKS = 1024;

class ReplayBlock {
  readonly data: Buffer;
  readonly offsets?: Uint16Array;
  readonly encoding: "utf8" | "utf16le";
  bytes: number;
  seq: number;

  constructor(readonly first: number, readonly baseline: boolean, text: string, bytes: number) {
    this.seq = first;
    this.bytes = bytes;
    // Keep unpaired surrogates verbatim for JSON. UTF-8 encoding would replace them.
    this.encoding = /[\ud800-\udfff]/u.test(text) ? "utf16le" : "utf8";
    if (this.encoding === "utf8" && bytes <= PACKED_BYTES) this.offsets = new Uint16Array(PACKED_WRITES);
    // Copy slices so a small surviving tail cannot pin a multi-megabyte write.
    this.data = Buffer.allocUnsafeSlow(this.offsets ? PACKED_BYTES : Buffer.byteLength(text, this.encoding));
    this.data.write(text, this.encoding);
  }

  get allocation(): number { return this.data.byteLength + (this.offsets?.byteLength ?? 0); }

  append(text: string, bytes: number): boolean {
    const index = this.seq + 1 - this.first;
    if (!this.offsets || index >= PACKED_WRITES
      || this.bytes + bytes > PACKED_BYTES || /[\ud800-\udfff]/u.test(text)) return false;
    this.offsets[index] = this.bytes;
    this.data.write(text, this.bytes);
    this.bytes += bytes;
    this.seq++;
    return true;
  }

  after(cursor: number): string {
    if (!this.offsets) return this.data.toString(this.encoding);
    const start = cursor < this.first ? 0 : this.offsets[cursor + 1 - this.first]!;
    return this.data.toString("utf8", start, this.bytes);
  }
}

/** One FIFO budget across all devices, charging allocated payloads and cursor tables. */
export class TerminalReplayBudget {
  private readonly blocks = new Map<ReplayBlock, MobileTerminalReplay>();
  private allocated = 0;

  constructor(private readonly limit = 64 * 1024 * 1024) {}

  retain(block: ReplayBlock, replay: MobileTerminalReplay): void {
    this.blocks.set(block, replay);
    this.allocated += block.allocation;
    while (this.allocated > this.limit) this.blocks.values().next().value!.discardOldest();
  }

  release(block: ReplayBlock): void {
    this.blocks.delete(block);
    this.allocated -= block.allocation;
  }
}

export class MobileTerminalReplay {
  private readonly blocks = new Array<ReplayBlock | undefined>(MAX_BLOCKS);
  private head = 0;
  private liveBytes = 0;
  blockCount = 0;
  seq = 0;
  discardedThrough = 0;

  constructor(private readonly budget: TerminalReplayBudget, private readonly relay: boolean) {}

  private at(index: number): ReplayBlock {
    return this.blocks[(this.head + index) % MAX_BLOCKS]!;
  }

  append(text: string, reset = false): void {
    if (!text) return;
    const bytes = Buffer.byteLength(text);
    if (bytes > TERMINAL_RING_BYTES) {
      this.clear();
      this.discardedThrough = ++this.seq;
      return;
    }
    // The initial screen gets a separate byte allowance until the first live gap.
    const baseline = reset && this.seq === 0;
    const parts = splitTerminalOutput(text, bytes, this.relay);
    for (const part of parts) {
      const size = parts.length === 1 ? bytes : Buffer.byteLength(part);
      const tail = this.blockCount ? this.at(this.blockCount - 1) : undefined;
      this.seq++;
      if (!baseline) this.liveBytes += size;
      if (!tail || tail.baseline !== baseline || !tail.append(part, size)) {
        if (this.blockCount === MAX_BLOCKS) this.discardOldest();
        const block = new ReplayBlock(this.seq, baseline, part, size);
        this.blocks[(this.head + this.blockCount++) % MAX_BLOCKS] = block;
        this.budget.retain(block, this);
      }
      while (this.liveBytes > TERMINAL_RING_BYTES) this.discardOldest();
    }
  }

  discardOldest(): void {
    const block = this.at(0);
    this.blocks[this.head] = undefined;
    this.head = (this.head + 1) % MAX_BLOCKS;
    this.blockCount--;
    if (!block.baseline) this.liveBytes -= block.bytes;
    this.discardedThrough = block.seq;
    this.budget.release(block);
  }

  clear(): void {
    while (this.blockCount) this.discardOldest();
  }

  after(cursor: number, maxBytes = Infinity, raw = false) {
    let start = 0, end = this.blockCount;
    while (start < end) {
      const middle = Math.floor((start + end) / 2);
      if (this.at(middle).seq <= cursor) start = middle + 1;
      else end = middle;
    }
    const parts: string[] = [];
    let bytes = raw ? 0 : 2;
    for (let index = start; index < this.blockCount; index++) {
      const block = this.at(index);
      const part = block.after(cursor);
      if (maxBytes !== Infinity) {
        bytes += raw ? Buffer.byteLength(part) : jsonStringBytes(part) - 2;
        if (bytes > maxBytes) break;
      }
      parts.push(part);
      cursor = block.seq;
    }
    return { cursor, data: parts.join("") };
  }
}
