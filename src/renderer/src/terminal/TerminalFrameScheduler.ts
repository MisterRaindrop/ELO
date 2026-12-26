// A 120 Hz frame lasts 8.33 ms. Bound synchronous JS and the work handed to
// xterm's asynchronous parser separately, across all panes in the document.
export const frameMs = 1000 / 120;
export const minSlice = 2 * 1024;
const frameBudgetMs = 2.5;
const frameChars = 32 * 1024;
const maxWaitFrames = 4;

export type TerminalPanePriority = "focused" | "visible" | "background";

interface FrameTask {
  priority(): number;
  submit(limit: number): number;
}

const schedulers = new WeakMap<Document, TerminalFrameScheduler>();

export function terminalFrameScheduler(): TerminalFrameScheduler {
  let scheduler = schedulers.get(document);
  if (!scheduler) {
    scheduler = new TerminalFrameScheduler();
    schedulers.set(document, scheduler);
  }
  return scheduler;
}

class TerminalFrameScheduler {
  private readonly waiting = new Map<FrameTask, number>();
  private frame?: { id: number };
  private drawing = false;
  private tick = 0;
  private lastEcho = -Infinity;
  private echoOwner?: FrameTask;

  // At most one small, focused echo skips the queue per window per tick.
  allowEcho(task: FrameTask): boolean {
    const now = performance.now();
    if (this.drawing || now - this.lastEcho < frameMs) return false;
    this.lastEcho = now;
    this.echoOwner = task;
    return true;
  }

  schedule(task: FrameTask): void {
    if (!this.waiting.has(task)) this.waiting.set(task, this.tick);
    this.requestFrame();
  }

  cancel(task: FrameTask): void {
    this.waiting.delete(task);
    if (this.echoOwner === task) {
      this.echoOwner = undefined;
      this.lastEcho = -Infinity;
    }
    if (!this.waiting.size && this.frame) {
      cancelAnimationFrame(this.frame.id);
      this.frame = undefined;
    }
  }

  private requestFrame(): void {
    if (this.drawing || this.frame || !this.waiting.size) return;
    const frame = { id: 0 };
    this.frame = frame;
    frame.id = requestAnimationFrame((frameStart) => {
      if (this.frame !== frame) return;
      this.frame = undefined;
      this.drawing = true;
      try {
        this.draw(frameStart);
      } finally {
        this.drawing = false;
        this.requestFrame();
      }
    });
  }

  private draw(frameStart: number): void {
    const start = performance.now();
    const deadline = start + frameBudgetMs;
    const priority = (task: FrameTask, queued: number): number => {
      const age = this.tick - queued;
      return age >= maxWaitFrames ? -age : task.priority();
    };
    // Snapshot the ready set. A synchronous parse can requeue its writer,
    // but never spends a second slice of this tick. Equal ranks stay FIFO.
    const ready = [...this.waiting].sort(([a, qa], [b, qb]) => priority(a, qa) - priority(b, qb));
    this.tick++;
    let remaining = frameChars;
    for (const [task, queued] of ready) {
      if (this.waiting.get(task) !== queued) continue;
      const now = performance.now();
      if (remaining < minSlice || now >= deadline) break;
      // Some throttled displays consistently report a late frame. Keep one
      // minimum slice for the entire window so the queue can still progress.
      if (frameStart + frameMs - now < 3) remaining = Math.min(remaining, minSlice);
      this.waiting.delete(task);
      const limit = this.waiting.size ? Math.min(remaining, frameChars / 2) : remaining;
      remaining -= task.submit(limit);
    }
  }
}
