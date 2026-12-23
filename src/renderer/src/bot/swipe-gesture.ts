/** Width of the 编辑 + 删除 buttons a row slides aside to show. */
export const swipeActionsWidth = 128;
/** A pause longer than this between wheel events ends the gesture. */
export const swipeGestureEndMs = 90;
/** Travel before a gesture is judged sideways or up-and-down. */
const decideAfterPx = 6;
/** Speed (px/ms) that settles a released row in the direction it was moving, however far it got. */
const flickSpeed = 0.35;
/** Past the buttons the row still follows, at this fraction of the fingers' travel. */
const rubberBand = 0.25;

/**
 * Follows a sideways swipe on a list row the way Mail does: the row moves left with the
 * fingers (two-finger trackpad wheel events or a press-and-drag) to uncover its buttons on the
 * right, resists past them, and on release settles open or shut from where it is and how fast
 * it was going. It never moves right of its place, so a swipe right only shuts an open row.
 * The first few pixels decide the gesture; up-and-down belongs to the list, which keeps scrolling.
 */
export class SwipeTracker {
  private rowId?: string;
  private axis?: "x" | "y";
  private start = 0;
  private dx = 0;
  private dy = 0;
  private lastAt = -Infinity;
  private samples: Array<{ at: number; x: number }> = [];

  /**
   * One wheel event on `rowId`, which sat `startOffset` px aside (negative = left) when the
   * gesture began. Returns the offset to draw while the row owns the gesture, "pending" while
   * the direction is undecided but leans sideways, undefined to let the list scroll.
   */
  wheel(rowId: string, deltaX: number, deltaY: number, now: number, startOffset: number): number | "pending" | undefined {
    if (rowId !== this.rowId || now - this.lastAt > swipeGestureEndMs) this.begin(rowId, startOffset);
    this.lastAt = now;
    // A positive deltaX is the fingers moving left, which carries the row left.
    return this.step(-deltaX, deltaY, now);
  }

  /** Starts a press-and-drag on `rowId`. */
  press(rowId: string, startOffset: number, now: number): void {
    this.begin(rowId, startOffset);
    this.lastAt = now;
  }

  /** The pointer moved by (dx, dy) since its last report during a press-and-drag. */
  drag(dx: number, dy: number, now: number): number | "pending" | undefined {
    if (!this.rowId) return undefined;
    this.lastAt = now;
    return this.step(dx, dy, now);
  }

  /** True while a row is being moved by the current gesture. */
  get tracking(): boolean {
    return this.axis === "x";
  }

  /** The fingers are off: whether the row settles open. Nothing when no row took the gesture. */
  release(now: number): { rowId: string; open: boolean } | undefined {
    const rowId = this.rowId;
    const tracked = this.axis === "x";
    this.rowId = undefined;
    this.axis = undefined;
    if (!rowId || !tracked) return undefined;
    const x = Math.min(0, this.start + this.dx);
    const recent = this.samples.filter((sample) => now - sample.at <= 80 + swipeGestureEndMs);
    const first = recent[0];
    const last = recent[recent.length - 1];
    const speed = first && last && last.at > first.at ? (last.x - first.x) / (last.at - first.at) : 0;
    // A flick keeps going: open when it heads left, shut when it heads back.
    const open = Math.abs(speed) >= flickSpeed ? speed < 0 && x < 0 : x < -swipeActionsWidth / 2;
    return { rowId, open };
  }

  private begin(rowId: string, startOffset: number): void {
    this.rowId = rowId;
    this.axis = undefined;
    this.start = startOffset;
    this.dx = 0;
    this.dy = 0;
    this.samples = [];
  }

  private step(dx: number, dy: number, now: number): number | "pending" | undefined {
    this.dx += dx;
    this.dy += dy;
    if (!this.axis) {
      if (Math.abs(this.dx) + Math.abs(this.dy) < decideAfterPx) return Math.abs(dx) > Math.abs(dy) ? "pending" : undefined;
      this.axis = Math.abs(this.dx) > Math.abs(this.dy) * 1.2 ? "x" : "y";
    }
    if (this.axis === "y") return undefined;
    const x = Math.min(0, this.start + this.dx);
    this.samples.push({ at: now, x });
    if (this.samples.length > 12) this.samples.shift();
    return resisted(x);
  }
}

/** The offset to draw for a raw offset (zero or negative): 1:1 up to the buttons' width, then resisting. */
export function resisted(x: number): number {
  const over = -x - swipeActionsWidth;
  return over <= 0 ? x : -(swipeActionsWidth + over * rubberBand);
}

/** The resting offset of a row, open or shut. */
export function restingOffset(open: boolean): number {
  return open ? -swipeActionsWidth : 0;
}
