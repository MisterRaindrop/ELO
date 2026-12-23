import type { ExecutionState } from "../../shared/execution-contracts";

/**
 * The only allowed execution state transitions. Every state write goes through
 * ExecutionStore.transition, which calls assertTransition; nothing else may
 * change `state`.
 */
const transitions: Readonly<Record<ExecutionState, readonly ExecutionState[]>> = {
  // A pre-existing Agent/setup menu may need an answer before takeover.
  queued: ["understanding", "running", "waiting_user", "failed", "cancelled"],
  // The Agent may ask for a permission even while only reporting.
  understanding: ["waiting_user", "waiting_approval", "reconnecting", "failed", "cancelled"],
  // waiting_user covers plan confirmation, questions, and a user pause.
  waiting_user: ["queued", "running", "understanding", "waiting_user", "verifying", "failed", "cancelled"],
  // `running → done` is used only by a lightweight chat turn. Supervised work
  // still goes through verification before BotSupervisor can finish it.
  running: ["waiting_approval", "waiting_user", "reconnecting", "verifying", "done", "failed", "cancelled"],
  waiting_approval: ["running", "understanding", "waiting_user", "reconnecting", "failed", "cancelled"],
  // Reconnecting returns to whichever phase lost the host.
  reconnecting: ["running", "understanding", "waiting_user", "waiting_approval", "verifying", "failed", "cancelled"],
  // An Agent claiming completion only reaches done through verification (B-8).
  // Without acceptance commands, verification asks the user instead.
  verifying: ["done", "running", "waiting_user", "reconnecting", "failed", "cancelled"],
  done: [],
  failed: [],
  cancelled: [],
};

export function canTransition(from: ExecutionState, to: ExecutionState): boolean {
  return transitions[from].includes(to);
}

export function assertTransition(from: ExecutionState, to: ExecutionState): void {
  if (!canTransition(from, to)) throw new Error(`Invalid execution transition: ${from} → ${to}`);
}
