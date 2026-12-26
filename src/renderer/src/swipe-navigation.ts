/**
 * Back / forward from a two-finger sideways swipe on the trackpad, the way Safari takes it
 * (System Settings › Trackpad › Swipe between pages, on by default). macOS hands a browser view
 * such a swipe only as wheel events, so it is read from them: fingers moving right (deltaX < 0)
 * go back, left go forward. Electron's own `swipe` event fires only for the old three-finger
 * setting, which most Macs (this one too) use for switching spaces instead.
 */

/** Sideways travel, in wheel pixels, that turns a swipe into a navigation. */
export const swipeNavigationThresholdPx = 150;
/** A pause longer than this between wheel events ends the gesture (momentum events come every ~16 ms). */
export const swipeNavigationGestureEndMs = 220;
/** Travel before the gesture is judged sideways or up-and-down. */
const decideAfterPx = 10;

export type SwipeDirection = "back" | "forward";

export type SwipeStep =
  | { kind: "none" }
  | { kind: "progress"; direction: SwipeDirection; progress: number }
  | { kind: "navigate"; direction: SwipeDirection };

/**
 * Follows one gesture at a time. A gesture that starts where something can scroll sideways, or
 * starts up-and-down, belongs to that scrolling and never navigates; one that navigated takes no
 * second step, and its momentum is swallowed until the fingers have been still for a moment.
 */
export class SwipeNavigator {
  private state: "open" | "tracking" | "done" | "ignored" = "open";
  private dx = 0;
  private dy = 0;
  private lastAt = -Infinity;
  private originBlocked?: (direction: SwipeDirection) => boolean;
  private checkedDirection?: SwipeDirection;

  /**
   * One wheel event. `blocked` says whether the place it happened can itself take the sideways
   * scroll. Keep the starting target until the accumulated delta identifies the direction.
   */
  wheel(deltaX: number, deltaY: number, now: number, blocked: (direction: SwipeDirection) => boolean): SwipeStep {
    if (now - this.lastAt > swipeNavigationGestureEndMs) this.reset();
    this.lastAt = now;
    if (this.state === "done" || this.state === "ignored") return { kind: "none" };
    this.originBlocked ??= blocked;
    this.dx += deltaX;
    this.dy += deltaY;
    if (this.state === "open") {
      if (Math.abs(this.dx) + Math.abs(this.dy) < decideAfterPx) return { kind: "none" };
      // Clearly sideways, or the list keeps scrolling.
      if (Math.abs(this.dy) * 1.5 >= Math.abs(this.dx)) {
        this.state = "ignored";
        return { kind: "none" };
      }
      this.state = "tracking";
    }
    const direction: SwipeDirection = this.dx < 0 ? "back" : "forward";
    if (direction !== this.checkedDirection && Math.abs(this.dx) >= decideAfterPx) {
      this.checkedDirection = direction;
      if (this.originBlocked(direction)) {
        this.state = "ignored";
        return { kind: "none" };
      }
    }
    const progress = Math.min(1, Math.abs(this.dx) / swipeNavigationThresholdPx);
    if (progress < 1) return { kind: "progress", direction, progress };
    this.state = "done";
    return { kind: "navigate", direction };
  }

  /** Whether the current gesture is over (no wheel event for a while), so its indicator can go. */
  ended(now: number): boolean {
    return now - this.lastAt > swipeNavigationGestureEndMs;
  }

  private reset(): void {
    this.state = "open";
    this.dx = 0;
    this.dy = 0;
    this.originBlocked = undefined;
    this.checkedDirection = undefined;
  }
}

/**
 * Whether the gesture belongs to the place it started: a Bot row's own swipe, a spot that opts
 * out, or something between there and the window that can still scroll that way.
 */
export function swipeBlockedAt(target: EventTarget | null, direction: SwipeDirection): boolean {
  for (let element = target instanceof Element ? target : null; element; element = element.parentElement) {
    if (element.matches("[data-swipe-id], [data-sidebar-swipe], [data-no-swipe-navigation], .monaco-editor")) return true;
    if (element.scrollWidth <= element.clientWidth + 1) continue;
    const overflow = getComputedStyle(element).overflowX;
    if (overflow !== "auto" && overflow !== "scroll") continue;
    if (direction === "back" ? element.scrollLeft > 0 : element.scrollLeft + element.clientWidth < element.scrollWidth - 1) return true;
  }
  return false;
}
