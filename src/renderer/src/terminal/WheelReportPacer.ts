/** tmux's copy mode scrolls this many lines for each wheel report it gets. */
export const linesPerWheelReport = 5;
/** A pause longer than this starts a new gesture: a wheel notch, or a fresh swipe. */
const gesturePauseMs = 250;

/**
 * Turns pixel scrolling into wheel reports for a program that tracks the mouse.
 * xterm sends one report for every line a trackpad travels, and tmux scrolls five lines per
 * report, so a swipe moved tmux five times as far as the same swipe moves plain scrollback.
 * Here a report goes out per five lines of travel. The first movement of a gesture answers at
 * once, so a single wheel notch or a short flick still scrolls, and what follows pays it back.
 */
export class WheelReportPacer {
  private travel = 0;
  private direction = 0;
  private lastAt = -Infinity;

  /** `lines` of travel (signed, fractional) → signed number of reports to send now. */
  reports(lines: number, now: number): number {
    const direction = Math.sign(lines);
    if (!direction) return 0;
    const fresh = direction !== this.direction || now - this.lastAt > gesturePauseMs;
    this.direction = direction;
    this.lastAt = now;
    if (fresh) this.travel = 0;
    this.travel += lines;
    // Pixel steps divided by a row height rarely add up exactly; don't lose a report to rounding.
    let count = Math.trunc((this.travel + direction * 1e-6) / linesPerWheelReport);
    if (fresh && !count) count = direction;
    this.travel -= count * linesPerWheelReport;
    return count;
  }
}
