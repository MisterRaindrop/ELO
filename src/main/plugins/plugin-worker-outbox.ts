import type { ChildProcess } from "node:child_process";
import { estimatePluginPayloadBytes, WORKER_METHODS, type PluginEnvelope } from "../../shared/plugins/plugin-protocol";

export const MAX_WORKER_CALLS = 64;
export const MAX_WORKER_BYTES = 16 * 1024 * 1024;

interface QueuedMessage {
  message: PluginEnvelope;
  bytes: number;
  onFlushed?(): void;
}

/** Bound both our FIFO and messages accepted by Node but not yet flushed to the pipe. */
export class PluginWorkerOutbox {
  private readonly queue: QueuedMessage[] = [];
  private count = 0;
  private bytes = 0;
  private blocked?: QueuedMessage;
  private closed = false;

  constructor(private readonly child: Pick<ChildProcess, "send" | "connected">, private readonly failed: () => void) {}

  send(message: PluginEnvelope, bytes = estimatePluginPayloadBytes(message, MAX_WORKER_BYTES), onFlushed?: () => void): boolean {
    if (this.closed) return false;
    // Reserve room for cancellations, shutdown and overload replies under data pressure.
    const control = message.kind === "evt" || message.kind === "cancel" ||
      (message.kind === "res" && message.error) || (message.kind === "req" && message.method === WORKER_METHODS.canIdleExit);
    const limit = control ? MAX_WORKER_CALLS * 3 : MAX_WORKER_CALLS * 2;
    const byteLimit = MAX_WORKER_BYTES + (control ? 64 * 1024 : 0);
    if (this.count >= limit || this.bytes + bytes > byteLimit) return false;
    this.count++;
    this.bytes += bytes;
    this.queue.push({ message, bytes, onFlushed });
    this.drain();
    return true;
  }

  /** A request cancelled before it reaches the pipe must never execute. */
  removeRequest(id: number): boolean {
    const index = this.queue.findIndex(({ message }) => message.kind === "req" && message.id === id);
    if (index < 0) return false;
    this.bytes -= this.queue.splice(index, 1)[0]!.bytes;
    this.count--;
    return true;
  }

  close(): void {
    this.closed = true;
    this.queue.length = 0;
    this.blocked = undefined;
    this.count = this.bytes = 0;
  }

  private drain(): void {
    while (!this.closed && !this.blocked && this.queue.length) {
      const entry = this.queue.shift()!;
      try {
        if (!this.child.connected) throw new Error("IPC disconnected");
        // false means accepted but backpressured. Never resend it or unblock on an earlier write.
        const writable = this.child.send(entry.message, (error) => {
          if (this.closed) return;
          if (error) return this.fail();
          this.bytes -= entry.bytes;
          this.count--;
          entry.onFlushed?.();
          if (this.blocked === entry) {
            this.blocked = undefined;
            this.drain();
          }
        });
        if (!writable) this.blocked = entry;
      } catch {
        this.fail();
      }
    }
  }

  private fail(): void {
    this.close();
    this.failed();
  }
}
