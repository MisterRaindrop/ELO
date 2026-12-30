import type { TerminalChunk } from "../../../shared/contracts";
import { frameMs, minSlice, terminalFrameScheduler, type TerminalPanePriority } from "./TerminalFrameScheduler";

const idleEchoChars = 512;
const replaySlice = 16 * 1024;
const maxSlice = 128 * 1024;
// Main treats ten seconds without credit as a stalled renderer. Short replays
// still return a single ACK, long ones periodically report their parsed prefix.
const replayAckIntervalMs = 2_000;
// Floating terminals have no upstream ACK window. Hand sustained overflow to xterm's own
// bounded write buffer before queued packet objects or strings can exhaust the renderer heap.
const maxUncreditedPackets = 4_096;
const maxUncreditedChars = 4 * 1024 * 1024;

interface Replay {
  before(): void;
  progress?(): void;
  after(parsed: boolean): void;
}

interface Packet {
  chunk: TerminalChunk;
  replay?: Replay;
  credit?: { returned: number; lastAt: number };
  onResult?: (parsed: boolean) => void;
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
  private readonly scheduler = terminalFrameScheduler();
  private readonly task = {
    priority: (): number => {
      const pane = this.priority();
      if (pane === "background") return 3;
      if (this.queue[this.head]?.replay) return 2;
      return pane === "focused" ? 0 : 1;
    },
    submit: (limit: number): number => {
      // onResult can enqueue a packet and request a frame just before the
      // parse callback takes that packet. Recheck ownership at dispatch.
      if (this.pending.size || this.head === this.queue.length) return 0;
      return this.submit(Math.min(limit, this.limit));
    },
  };
  private lastWrite = -Infinity;
  private limit = 16 * 1024;
  private readonly pending = new Set<(parsed: boolean) => void>();
  private disposed = false;

  constructor(
    private readonly write: (text: string, parsed: () => void, replay: boolean) => void,
    private readonly ack: (connectionId: string, chars: number, epoch: number) => void,
    private readonly priority: () => TerminalPanePriority = () => "focused",
    private readonly accelerateLive: () => boolean = () => false,
  ) {}

  /** Read from onResult. A flush can leave writes in xterm after the queue empties. */
  get hasMoreQueued(): boolean {
    return this.head < this.queue.length || this.pending.size > 0;
  }

  enqueue(chunk: TerminalChunk, replay?: Replay, onResult?: (parsed: boolean) => void): void {
    const credit = replay && chunk.ack ? { returned: 0, lastAt: performance.now() } : undefined;
    this.queue.push({ chunk, replay, onResult, credit });
    this.queuedChars += chunk.data.length;
    const overflow = !chunk.ack && !replay && (this.queue.length - this.head > maxUncreditedPackets || this.queuedChars > maxUncreditedChars);
    if (document.visibilityState === "hidden" || overflow) {
      // Chromium suspends rAF when the page goes into the background.
      this.flush();
    } else if (!replay && this.pending.size === 0 && this.queue.length - this.head === 1 && chunk.data.length <= idleEchoChars
      && !highSurrogate(chunk.data, chunk.data.length - 1) && performance.now() - this.lastWrite >= frameMs
      && this.priority() === "focused" && this.scheduler.allowEcho(this.task)) {
      this.submit(this.limit);
    } else {
      this.schedule();
    }
  }

  private schedule(): void {
    if (this.head === this.queue.length || this.pending.size || this.disposed || this.flushing) return;
    this.scheduler.schedule(this.task);
  }

  /** Transfer pending data to xterm in FIFO order without waiting for another display tick. */
  flush(): void {
    this.scheduler.cancel(this.task);
    this.flushing = true;
    try {
      while (this.head < this.queue.length) this.submit(maxSlice, false);
    } finally {
      this.flushing = false;
    }
  }

  private submit(limit: number, paced = true): number {
    const packets = this.queue;
    const from = this.head;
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
      chars += (chunk.ack?.chars ?? 0) - (packet.credit?.returned ?? 0);
      end = packet.replay;
      this.head++;
      if (end || length === limit) break;
      // Tiny packets also cost JS time to assemble. Leave most of the 8.33 ms frame for xterm.
      if (paced && parts.length % 64 === 0 && performance.now() - start >= 1 && !highSurrogate(chunk.data, chunk.data.length - 1)) break;
    }
    const complete = this.head;
    const partial = this.offset > 0 ? packets[complete] : undefined;
    const credit = partial?.credit;
    if (partial === first && credit && ack && start - credit.lastAt >= replayAckIntervalMs) {
      // The sender caps credit below snapshot length. Reserve the final unit
      // for the last slice and account before a hidden-page flush can submit it.
      const prefix = Math.floor(ack.chars * this.offset / first.chunk.data.length);
      chars = prefix - credit.returned;
      credit.returned = prefix;
      credit.lastAt = start;
    }
    this.queuedChars -= length;
    if (this.head === this.queue.length || (this.head >= 512 && this.head * 2 >= this.queue.length)) {
      this.queue = this.queue.slice(this.head);
      this.head = 0;
    }

    this.lastWrite = start;
    let submitting = true;
    const finish = (parsed: boolean): void => {
      if (!this.pending.delete(finish)) return;
      if (!parsed && partial) partial.failed = true;
      try {
        if (parsed && partial && !partial.failed) partial.replay?.progress?.();
        end?.after(parsed && !first.failed);
      } catch {
        parsed = false;
      }
      // ACK frees transport credit even when the write was rejected. Report
      // success only after the last slice of a packet has actually parsed.
      if (ack && chars) this.ack(connectionId, chars, ack.epoch);
      if (!this.disposed) {
        for (let i = from; i < complete; i++) {
          const packet = packets[i];
          packet.onResult?.(parsed && !packet.failed);
        }
        if (!parsed && partial) {
          partial.onResult?.(false);
          partial.onResult = undefined;
        }
      }
      // xterm's asynchronous WriteBuffer yields on its own time budget. Keep
      // one slice in flight and never recurse on a synchronous parse. A held
      // live redraw may span packets, but a replay ends at its own boundary.
      if (parsed && paced && !submitting && !first.failed && !this.disposed && !this.pending.size) {
        const next = this.queue[this.head];
        const keepParsing = first.replay
          ? partial === first && next === first
          : next && !next.replay && this.accelerateLive() && document.visibilityState !== "hidden";
        if (keepParsing && this.priority() !== "background") {
          this.submit(replaySlice);
          return;
        }
      }
      if (paced && !first.replay && length >= this.limit / 2) {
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
    } finally {
      submitting = false;
    }
    return length;
  }

  dispose(): void {
    this.disposed = true;
    this.scheduler.cancel(this.task);
    for (const finish of this.pending) finish(false);
    for (let index = this.head; index < this.queue.length; index++) {
      const { chunk, replay, credit } = this.queue[index];
      replay?.after(false);
      if (chunk.ack) this.ack(chunk.connectionId, chunk.ack.chars - (credit?.returned ?? 0), chunk.ack.epoch);
    }
    this.queue = [];
    this.queuedChars = 0;
    this.head = 0;
  }
}
