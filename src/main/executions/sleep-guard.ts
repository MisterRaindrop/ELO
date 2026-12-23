import type { ExecutionRecord } from "../../shared/execution-contracts";

export interface PowerBlocker {
  start(type: "prevent-app-suspension"): number;
  stop(id: number): void;
}

/** States in which the Bot is actively pushing work and should keep the Mac awake (B-11). */
const PUSHING = new Set<ExecutionRecord["state"]>(["understanding", "running", "waiting_approval", "reconnecting", "verifying"]);

/**
 * Keeps macOS from idle-sleeping while a Bot is pushing a task, when the user
 * allows it. Closing the lid still sleeps the Mac; that cannot be prevented.
 */
export class SleepGuard {
  private blockerId?: number;

  constructor(private readonly blocker: PowerBlocker) {}

  update(enabled: boolean, executions: readonly Pick<ExecutionRecord, "state">[]): boolean {
    const want = enabled && executions.some((execution) => PUSHING.has(execution.state));
    if (want && this.blockerId === undefined) this.blockerId = this.blocker.start("prevent-app-suspension");
    if (!want && this.blockerId !== undefined) {
      this.blocker.stop(this.blockerId);
      this.blockerId = undefined;
    }
    return want;
  }

  dispose(): void {
    if (this.blockerId !== undefined) this.blocker.stop(this.blockerId);
    this.blockerId = undefined;
  }
}
