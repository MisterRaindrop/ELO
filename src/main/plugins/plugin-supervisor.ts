/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f,
 * src/main/plugins/workers/worker-supervision/plugin-supervisor.ts (adapted there from community
 * PR #5801 by gsxdsm): pure supervision policy, callers own timers and processes. Three restarts
 * after 500 ms, 2 s and 5 s, then `errored` until reset.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */

export type PluginRunState = "inactive" | "running" | "restarting" | "errored";

export type PluginRestartDecision =
  | { restart: true; delayMs: number; attempt: number }
  | { restart: false; state: PluginRunState };

export interface PluginSupervisionConfig {
  /** Zero disables restarts; the first crash marks errored. */
  maxRestarts: number;
  /** The final delay is reused after this schedule runs out. */
  backoffMs: number[];
}

const DEFAULT_CONFIG: PluginSupervisionConfig = { maxRestarts: 3, backoffMs: [500, 2_000, 5_000] };

export class PluginSupervisor {
  private readonly entries = new Map<string, { state: PluginRunState; restarts: number }>();
  private readonly config: PluginSupervisionConfig;

  constructor(config: Partial<PluginSupervisionConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    if (this.config.maxRestarts < 0) throw new Error("maxRestarts must be >= 0");
    if (this.config.backoffMs.length === 0) throw new Error("backoffMs must be non-empty");
  }

  getState(id: string): PluginRunState {
    return this.entries.get(id)?.state ?? "inactive";
  }

  restartCount(id: string): number {
    return this.entries.get(id)?.restarts ?? 0;
  }

  /** A fresh activation resets the crash history; a restart keeps it. */
  markRunning(id: string, options: { resetRestarts?: boolean } = {}): void {
    const prior = this.entries.get(id);
    this.entries.set(id, { state: "running", restarts: options.resetRestarts ? 0 : prior?.restarts ?? 0 });
  }

  markExited(id: string, info: { crashed: boolean }): PluginRestartDecision {
    if (!info.crashed) {
      this.entries.set(id, { state: "inactive", restarts: 0 });
      return { restart: false, state: "inactive" };
    }
    const entry = this.entries.get(id) ?? { state: "running" as const, restarts: 0 };
    if (entry.restarts >= this.config.maxRestarts) {
      this.entries.set(id, { state: "errored", restarts: entry.restarts });
      return { restart: false, state: "errored" };
    }
    const attempt = entry.restarts + 1;
    const index = Math.max(0, Math.min(entry.restarts, this.config.backoffMs.length - 1));
    this.entries.set(id, { state: "restarting", restarts: attempt });
    return { restart: true, delayMs: this.config.backoffMs[index]!, attempt };
  }

  reset(id: string): void {
    this.entries.delete(id);
  }
}
