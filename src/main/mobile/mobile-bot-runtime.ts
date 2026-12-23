import { BotSupervisor, type SupervisorOptions } from "../executions/BotSupervisor";
import type { StoredExecution } from "../executions/ExecutionStore";

/** Keeps the global stop in effect across a Mac restart. */
export class PausableBotSupervisor extends BotSupervisor {
  private paused: boolean;
  private offChange?: () => void;
  private readonly rustResumes = new Set<string>();

  constructor(private readonly runtime: SupervisorOptions, private readonly preference: {
    paused: boolean;
    save(paused: boolean): void;
    resumeRustExecution?(executionId: string): Promise<void>;
  } = { paused: false, save: () => undefined }) {
    super(runtime);
    this.paused = preference.paused;
    this.observeExecutions();
  }

  private observeExecutions(): void {
    this.offChange ??= this.runtime.store.onChange((execution) => {
      if (!this.paused || !this.canPause(execution)) return;
      queueMicrotask(() => {
        if (!this.paused || !this.offChange) return;
        const current = this.runtime.store.get(execution.id);
        if (current) this.pauseExecution(current);
      });
    });
  }

  override get pausedAll(): boolean {
    return this.paused;
  }

  protected override drivesExecution(id: string): boolean {
    return !this.rustResumes.has(id);
  }

  override start(): void {
    this.observeExecutions();
    if (this.paused) this.pauseActiveExecutions();
    else if (!this.runtime.store.settings().resumeWorkOnRestart) {
      for (const execution of this.runtime.store.active()) {
        if (this.canPause(execution) || execution.state === "reconnecting"
          || (execution.state === "waiting_approval" && execution.transport === "native")) {
          this.pause(execution.id, "restart");
        }
      }
    }
    super.start();
  }

  override stop(timeoutMs = 0): Promise<void> {
    this.offChange?.();
    this.offChange = undefined;
    return super.stop(timeoutMs);
  }

  setPausedAll(paused: boolean): void {
    if (paused) {
      this.preference.save(true);
      this.paused = true;
      this.haltReplies([...new Set(this.replying().map(({ conversationId }) => conversationId))]);
      this.pauseActiveExecutions();
      return;
    }
    const rustExecutions = this.runtime.store.transaction(() => {
      const rustExecutions: string[] = [];
      for (const execution of this.runtime.store.active()) {
        if (execution.state !== "waiting_user" || execution.waitingFor !== "paused") continue;
        const transitions = this.runtime.store.events(execution.id).filter((event) => event.kind === "state" || event.kind === "state_changed");
        if (transitions.at(-1)?.detail?.by !== "global") continue;
        if (transitions.at(-2)?.kind === "state_changed" && this.preference.resumeRustExecution) {
          rustExecutions.push(execution.id);
        } else if (this.paused) {
          super.resume(execution.id, "global");
        }
      }
      if (this.paused) this.preference.save(false);
      return rustExecutions;
    });
    this.paused = false;
    for (const id of rustExecutions) {
      if (this.rustResumes.has(id)) continue;
      this.rustResumes.add(id);
      void this.preference.resumeRustExecution?.(id)
        .catch((error: unknown) => console.error("恢复 Rust Bot 任务失败", error))
        .finally(() => this.rustResumes.delete(id));
    }
  }

  private pauseActiveExecutions(): void {
    for (const execution of this.runtime.store.active()) {
      this.bump(execution.id);
      this.pauseExecution(execution);
    }
  }

  private canPause(execution: StoredExecution): boolean {
    return execution.state === "running" || execution.state === "understanding" || execution.state === "verifying";
  }

  private pauseExecution(execution: StoredExecution): void {
    if (this.canPause(execution)) this.pause(execution.id, "global");
  }
}
