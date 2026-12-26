import { ipcChannels, type TerminalChunk } from "../../../shared/contracts";

export type TerminalDeliveryStatus = "live" | "restoring" | "degraded";
type DeliveryChunk = TerminalChunk & { outputGap?: string; gap?: boolean };

const viewers = new Map<string, TerminalRecovery>();
const retryDelays = [200, 400];
const legacyGap = "\x18\x1b[?2026l";

/** A hot view's restore is owned by App. Surface its final failure in the affected pane. */
export function notifyTerminalRestoreFailure(connectionId: string): void {
  viewers.get(connectionId)?.degrade();
}

/** A damaged pane takes ownership of its redraw when it comes back to the front. */
export function terminalRedrawPending(connectionId: string): boolean {
  return viewers.get(connectionId)?.redrawPending ?? false;
}

// Older mirrors only ended an incomplete control sequence and synchronized frame.
// Limit that fallback to recovery-shaped packets, not arbitrary live ANSI output.
export function hasTerminalGap(chunk: DeliveryChunk): boolean {
  return !!chunk.outputGap || !!chunk.gap || (chunk.outputSeq !== undefined && (chunk.reset
    ? chunk.synchronizedOutputMode === false && chunk.data.endsWith(legacyGap)
    : chunk.data === legacyGap && chunk.ack?.chars !== chunk.data.length));
}

interface Attempt {
  after?: number;
  snapshot?: DeliveryChunk;
  timer?: number;
}

/** One subscription's screen state. Credit can be returned much earlier (hidden
 * pages) or even for failed writes, so only xterm callbacks move appliedSeq. */
export class TerminalRecovery {
  receivedSeq?: number;
  appliedSeq?: number;
  epoch?: number;
  needsResync = false;
  status: TerminalDeliveryStatus = "live";
  private order = 0;
  private damagedThrough = 0;
  private active = true;
  private disposed = false;
  private pending?: Attempt;
  private retryTimer?: number;
  private failures = 0;

  constructor(
    private readonly source: string | (() => Promise<void>),
    private readonly generation: number | undefined,
    private readonly onStatus: (status: TerminalDeliveryStatus) => void,
  ) {
    if (typeof source === "string") viewers.set(source, this);
  }

  get redrawPending(): boolean {
    return this.pending !== undefined || this.retryTimer !== undefined;
  }

  /** Track receipt immediately, including credit stripped from hidden packets.
   * The result handler is called once per packet, even for sliced writes. */
  receive(chunk: DeliveryChunk): (parsed: boolean) => void {
    const { outputSeq, reset } = chunk;
    const order = ++this.order;
    const gap = hasTerminalGap(chunk);
    const skipped = !reset && outputSeq !== undefined && this.receivedSeq !== undefined
      && outputSeq !== this.receivedSeq + chunk.data.length;
    this.receivedSeq = outputSeq;
    if (chunk.ack) this.epoch = chunk.ack.epoch;
    if (gap || skipped) this.missing(order, gap);
    else if (reset && this.pending?.after !== undefined && order > this.pending.after && !this.pending.snapshot) {
      // The packet can arrive before the restore IPC resolves. From now on only
      // progress parsing this snapshot extends its deadline.
      this.pending.snapshot = chunk;
      this.watchProgress(this.pending);
    }

    return (parsed) => {
      if (this.disposed) return;
      if (!parsed) {
        this.missing(order, !!reset);
        return;
      }
      if (reset && order > this.damagedThrough) {
        // A reset queued before the current park cannot complete its redraw.
        if (this.pending && (this.pending.after === undefined || order <= this.pending.after)) return;
        this.cancel();
        this.needsResync = false;
        this.setStatus("live");
      }
      if (!this.needsResync) this.appliedSeq = outputSeq;
    };
  }

  parsedSlice(chunk: DeliveryChunk): void {
    if (this.pending?.snapshot === chunk) this.watchProgress(this.pending);
  }

  setActive(active: boolean): void {
    this.active = active;
    if (!active) this.cancel();
    else if (this.needsResync && this.status !== "degraded") this.request(true);
  }

  /** Request a fresh cut unless the owner already parked the subscription. */
  restore(park: boolean): void {
    this.needsResync = true;
    this.request(park);
  }

  degrade(): void {
    this.cancel();
    this.needsResync = true;
    this.damagedThrough = this.order;
    this.setStatus("degraded");
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
    if (typeof this.source === "string" && viewers.get(this.source) === this) viewers.delete(this.source);
  }

  private setStatus(status: TerminalDeliveryStatus): void {
    if (status === this.status) return;
    this.status = status;
    this.onStatus(status);
  }

  private missing(order: number, recovery: boolean): void {
    this.damagedThrough = Math.max(order, this.damagedThrough);
    this.needsResync = true;
    if (this.status === "degraded") return;
    if (recovery && this.pending?.after !== undefined && order > this.pending.after) {
      this.failed(this.pending);
    } else {
      this.request(true);
    }
  }

  private request(park: boolean): void {
    if ((park && !this.active) || this.disposed || this.redrawPending) return;
    const attempt: Attempt = {};
    this.pending = attempt;
    this.setStatus("restoring");
    const run = async (): Promise<void> => {
      if (typeof this.source === "function") {
        // Floating terminals receive a fresh daemon snapshot on reattachment.
        attempt.after = this.order;
        await this.source();
      } else {
        const subscription = { connectionId: this.source, ...(this.generation === undefined ? {} : { generation: this.generation }) };
        // Main only redraws parked subscriptions. Recheck ownership after every
        // await so a view hidden, disconnected or replaced stays parked.
        if (park) await window.moshi.invoke(ipcChannels.terminalPark, subscription);
        if (this.pending !== attempt) return;
        attempt.after = this.order;
        const restored = await window.moshi.invoke(ipcChannels.terminalRestore, { ...subscription, redraw: true });
        if (this.pending !== attempt) return;
        if (!restored) return this.failed(attempt);
      }
      // A successful reply only means the snapshot was sent.
      if (this.pending === attempt && !attempt.snapshot) this.watchProgress(attempt);
    };
    // Allow for three ten-second capture attempts and draining an old epoch.
    attempt.timer = window.setTimeout(() => this.failed(attempt), 45_000);
    void run().catch(() => this.failed(attempt));
  }

  private watchProgress(attempt: Attempt): void {
    window.clearTimeout(attempt.timer);
    attempt.timer = window.setTimeout(() => this.failed(attempt), 10_000);
  }

  private failed(attempt: Attempt): void {
    if (this.pending !== attempt) return;
    window.clearTimeout(attempt.timer);
    this.pending = undefined;
    const delay = retryDelays[this.failures++];
    if (delay === undefined) return this.degrade();
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = undefined;
      this.request(true);
    }, delay);
  }

  private cancel(): void {
    window.clearTimeout(this.pending?.timer);
    window.clearTimeout(this.retryTimer);
    this.pending = undefined;
    this.retryTimer = undefined;
    this.failures = 0;
  }
}
