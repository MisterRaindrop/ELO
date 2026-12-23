// The destination a clicked notification names, kept in main until the window takes it. A click can
// open the window, and the message would be lost if sent before the window listens: the window
// takes the target when it starts listening, and again each time main nudges it.
import type { ActivityFocusTarget } from "../../shared/activity";

/** A click older than this opens nothing: the user has moved on. */
const STALE_MS = 60_000;
type WorkspaceFocus = { kind: "bot" | "autopilot"; id: string };

export class ActivityFocusQueue {
  private pending: { target: ActivityFocusTarget | WorkspaceFocus; at: number } | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  /** The latest click replaces any earlier one not taken yet. */
  offer(target: ActivityFocusTarget | WorkspaceFocus): void {
    const destination = "sessionId" in target
      ? { hostId: target.hostId, sessionId: target.sessionId }
      : { kind: target.kind, id: target.id };
    this.pending = { target: destination, at: this.now() };
  }

  /** The waiting click, once: taking it is the window's acknowledgement. */
  take(): ActivityFocusTarget | undefined {
    const pending = this.pending;
    if (!pending || "kind" in pending.target) return;
    this.pending = undefined;
    return this.now() - pending.at <= STALE_MS ? pending.target : undefined;
  }

  /** The three consumers mount independently. Only the matching one may take the click. */
  takeWorkspace(kind: WorkspaceFocus["kind"]): string | undefined {
    const pending = this.pending;
    if (!pending || !("kind" in pending.target) || pending.target.kind !== kind) return;
    this.pending = undefined;
    return this.now() - pending.at <= STALE_MS ? pending.target.id : undefined;
  }
}
