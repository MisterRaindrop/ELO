import type { AutopilotRun, AutopilotRunState } from "../../../shared/autopilot-contracts";

export const INBOX_STATES: readonly AutopilotRunState[] = [
  "inbox_ready",
  "waiting_decision",
  "waiting_approval",
];

export const BACKGROUND_STATES: readonly AutopilotRunState[] = [
  "queued",
  "preparing",
  "running",
  "verifying",
  "cross_reviewing",
  "rate_limited",
  "paused",
];

export function summarizeRuns(runs: readonly Pick<AutopilotRun, "state" | "unread">[]) {
  let unreadInbox = 0, running = 0, waitingAction = 0;
  for (const run of runs) {
    if (run.unread && INBOX_STATES.includes(run.state)) unreadInbox++;
    if (run.state !== "paused" && BACKGROUND_STATES.includes(run.state)) running++;
    if (run.state === "waiting_decision" || run.state === "waiting_approval") waitingAction++;
  }
  return { unreadInbox, running, waitingAction };
}
