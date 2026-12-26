import type { WebContents } from "electron";
import { ipcChannels } from "../../shared/contracts";
import { snapshotDeltaChannels, type SnapshotBaseline } from "../../shared/snapshot-delta";
import { snapshotDelta } from "../application/snapshot-coordinator";

/** One in-flight delta and one replaceable pending reference per document.
 * Full-snapshot clients need no ACK and also benefit from burst coalescing. */
export class SnapshotDelivery {
  private pending?: SnapshotBaseline;
  private scheduled = false;
  private awaitingAck = false;

  constructor(private readonly contents: WebContents, private sent: SnapshotBaseline, private readonly delta: boolean) {}

  publish(next: SnapshotBaseline): void {
    if (next.revision <= (this.pending ?? this.sent).revision) return;
    this.pending = next;
    this.schedule();
  }

  acknowledge(revision: unknown): void {
    if (!this.awaitingAck || revision !== this.sent.revision) return;
    this.awaitingAck = false;
    this.schedule();
  }

  dispose(): void {
    this.pending = undefined;
  }

  private schedule(): void {
    if (this.scheduled || this.awaitingAck || !this.pending) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      const next = this.pending;
      this.pending = undefined;
      if (!next || this.contents.isDestroyed()) return;
      const patch = this.delta ? snapshotDelta(this.sent, next) : undefined;
      try {
        if (patch) this.contents.send(snapshotDeltaChannels.changed, patch);
        else this.contents.send(ipcChannels.snapshotChanged, next.snapshot);
      } catch {
        // The frame may be torn down during dispatch. Keep the last good
        // baseline so the next publish still includes any missed changes.
        return;
      }
      this.awaitingAck = this.delta;
      this.sent = next;
    });
  }
}
