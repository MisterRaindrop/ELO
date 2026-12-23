import type { TerminalChunk } from "../../../shared/contracts";

const idleEchoChars = 512;
const frameMs = 1000 / 120;
const minSlice = 2 * 1024;
const maxSlice = 128 * 1024;
// Floating terminals have no upstream ACK window. Hand sustained overflow to xterm's own
// bounded write buffer before queued packet objects or strings can exhaust the renderer heap.
const maxUncreditedPackets = 4_096;
const maxUncreditedChars = 4 * 1024 * 1024;

interface Replay {
  before(): void;
  after(parsed: boolean): void;
}

interface Packet {
  chunk: TerminalChunk;
  replay?: Replay;
  failed?: boolean;
}

function highSurrogate(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code >= 0xd800 && code <= 0xdbff;
}

/** Pace the foreground parser. xterm's write callback can run synchronously after keyboard input. */
export class TerminalFrameWriter {
  private queue: Packet[] = [];
  private head = 0;
  private queuedChars = 0;
  private flushing = false;
  private offset = 0;
  private frame?: { id: number };
  private lastWrite = -Infinity;
  private limit = 16 * 1024;
  private readonly pending = new Set<(parsed: boolean) => void>();
  private disposed = false;

  constructor(
    private readonly write: (text: string, parsed: () => void, replay: boolean) => void,
    private readonly ack: (connectionId: string, chars: number, epoch: number) => void,
  ) {}

  enqueue(chunk: TerminalChunk, replay?: Replay): void {
    this.queue.push({ chunk, replay });
    this.queuedChars += chunk.data.length;
    const overflow = !chunk.ack && !replay && (this.queue.length - this.head > maxUncreditedPackets || this.queuedChars > maxUncreditedChars);
    if (document.visibilityState === "hidden" || overflow) {
      // Chromium suspends rAF when the page goes into the background.
      this.flush();
    } else if (this.pending.size === 0 && this.frame === undefined && chunk.data.length <= idleEchoChars
      && !highSurrogate(chunk.data, chunk.data.length - 1) && performance.now() - this.lastWrite >= frameMs) {
      this.submit(this.limit);
    } else {
      this.schedule();
    }
  }

  private schedule(): void {
    if (this.head === this.queue.length || this.pending.size || this.frame !== undefined || this.disposed || this.flushing) return;
    const frame = { id: 0 };
    this.frame = frame;
    frame.id = requestAnimationFrame((frameStart) => {
      if (this.frame !== frame) return;
      this.frame = undefined;
      // Other panes may already have spent most of this display tick.
      const remainingMs = frameMs - (performance.now() - frameStart);
      this.submit(remainingMs < 3 ? minSlice : this.limit);
    });
  }

  /** Transfer pending data to xterm in FIFO order without waiting for another display tick. */
  flush(): void {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame.id);
    this.frame = undefined;
    this.flushing = true;
    try {
      while (this.head < this.queue.length) this.submit(maxSlice, false);
    } finally {
      this.flushing = false;
    }
  }

  private submit(limit: number, paced = true): void {
    const first = this.queue[this.head];
    const { connectionId, ack } = first.chunk;
    const begin = this.offset === 0 ? first.replay?.before : undefined;
    const start = performance.now();
    const parts: string[] = [];
    let length = 0, chars = 0;
    let end: Replay | undefined;
    while (this.head < this.queue.length) {
      const packet = this.queue[this.head];
      const { chunk } = packet;
      if (packet !== first && (packet.replay || chunk.connectionId !== connectionId || chunk.ack?.epoch !== ack?.epoch)) break;
      let count = Math.min(chunk.data.length - this.offset, limit - length);
      // Leave the high half with the next slice, including when two IPC packets divide the pair.
      if (length + count === limit && highSurrogate(chunk.data, this.offset + count - 1)) count--;
      if (count > 0) parts.push(chunk.data.slice(this.offset, this.offset + count));
      length += count;
      this.offset += count;
      if (this.offset < chunk.data.length) break;
      this.offset = 0;
      chars += chunk.ack?.chars ?? 0;
      end = packet.replay;
      this.head++;
      if (end || length === limit) break;
      // Tiny packets also cost JS time to assemble. Leave most of the 8.33 ms frame for xterm.
      if (paced && parts.length % 64 === 0 && performance.now() - start >= 1 && !highSurrogate(chunk.data, chunk.data.length - 1)) break;
    }
    this.queuedChars -= length;
    if (this.head === this.queue.length || (this.head >= 512 && this.head * 2 >= this.queue.length)) {
      this.queue = this.queue.slice(this.head);
      this.head = 0;
    }

    this.lastWrite = start;
    const finish = (parsed: boolean): void => {
      if (!this.pending.delete(finish)) return;
      if (!parsed) first.failed = true;
      end?.after(parsed && !first.failed);
      if (ack && chars) this.ack(connectionId, chars, ack.epoch);
      if (paced && length >= this.limit / 2) {
        const elapsed = performance.now() - start;
        // xterm starts asynchronous parses on a timer. Chromium can spend 4 ms just delivering
        // that timer, even for a cheap write. Shrink on a missed frame and grow with headroom.
        if (elapsed > frameMs) this.limit = Math.max(minSlice, this.limit / 2);
        else if (elapsed < frameMs - 2) this.limit = Math.min(maxSlice, this.limit * 2);
      }
      if (document.visibilityState !== "hidden") this.schedule();
    };
    this.pending.add(finish);
    try {
      begin?.();
      this.write(parts.length === 1 ? parts[0] : parts.join(""), () => finish(true), !!first.replay);
    } catch {
      // xterm rejects writes at its background safety watermark. Always release delivery credit.
      finish(false);
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.frame !== undefined) cancelAnimationFrame(this.frame.id);
    this.frame = undefined;
    for (const finish of this.pending) finish(false);
    for (let index = this.head; index < this.queue.length; index++) {
      const { chunk, replay } = this.queue[index];
      replay?.after(false);
      if (chunk.ack) this.ack(chunk.connectionId, chunk.ack.chars, chunk.ack.epoch);
    }
    this.queue = [];
    this.queuedChars = 0;
    this.head = 0;
  }
}
