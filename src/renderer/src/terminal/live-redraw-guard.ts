const clearScrollback = /(?:\x1b\[|\x9b)3J/;
const quietMs = 120;
const maxHoldMs = 3_000;

export interface LiveRedrawHold {
  restore(): void;
  release(): void;
}

/** A resize can make a program rebuild scrollback in ordinary live output.
 * Capture intent and acquire the paint hold before enqueueing the clear. */
export class LiveRedrawGuard {
  private armedUntil = 0;
  private tail = "";
  private hold?: LiveRedrawHold;
  private quietTimer?: ReturnType<typeof setTimeout>;
  private deadline?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(private readonly begin: () => LiveRedrawHold | undefined) {}

  get active(): boolean {
    return this.hold !== undefined;
  }

  arm(windowMs = 2_000): void {
    if (this.disposed) return;
    const now = performance.now();
    if (now >= this.armedUntil) this.tail = "";
    this.armedUntil = now + windowMs;
  }

  inspectChunk(data: string): void {
    if (this.active) {
      // A slow parse must not look like silence. Only a drained queue can
      // start the quiet period again.
      this.cancelQuiet();
      return;
    }
    if (!this.armedUntil) return;
    if (performance.now() >= this.armedUntil) {
      this.disarm();
      return;
    }

    // ESC [ 3 J is four code units. Check the join without concatenating a
    // potentially megabyte-sized chunk with the preceding partial sequence.
    const edge = this.tail + data.slice(0, 3);
    if (!clearScrollback.test(edge) && !clearScrollback.test(data)) {
      this.tail = (data.length < 3 ? edge : data).slice(-3);
      return;
    }
    this.tail = "";
    this.hold = this.begin();
    if (this.hold) this.deadline = setTimeout(() => this.finish(true), maxHoldMs);
  }

  onChunkParsed(hasMoreQueued: boolean): void {
    if (!this.active) return;
    if (hasMoreQueued) this.cancelQuiet();
    else if (this.quietTimer === undefined) this.quietTimer = setTimeout(() => this.finish(true), quietMs);
  }

  onUserScroll(): void {
    this.finish(false);
  }

  onReset(): void {
    this.finish(false);
  }

  dispose(): void {
    this.disposed = true;
    this.finish(false);
  }

  private disarm(): void {
    this.armedUntil = 0;
    this.tail = "";
  }

  private cancelQuiet(): void {
    clearTimeout(this.quietTimer);
    this.quietTimer = undefined;
  }

  private finish(restore: boolean): void {
    if (!restore) this.disarm();
    const hold = this.hold;
    if (!hold) return;
    this.hold = undefined;
    this.cancelQuiet();
    clearTimeout(this.deadline);
    this.deadline = undefined;
    try {
      if (restore) hold.restore();
    } finally {
      hold.release();
    }
  }
}
