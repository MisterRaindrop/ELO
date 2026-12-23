import type { AgentBackendId, ExecutionMode, ExecutionRecord, WaitingFor } from "../../../shared/execution-contracts";
import { projectTaskRunToLegacyExecution, type TaskRun } from "./task-run-engine";

interface BotSessionIdentity {
  botId: string;
  sessionId: string;
}

/** Bot-owned bindings only. An omitted transport on an old binding means tmux. */
export type LegacyTmuxMigrationInput = BotSessionIdentity & ({ transport: "native" } | {
  transport?: "tmux";
  conversationArchived?: boolean;
  hasActiveExecution: boolean;
  hasRunningProcess: boolean;
  /** False means the session or its backing process is confirmed gone. Null means unreachable. */
  tmuxSessionExists: boolean | null;
  worktreeDirty: boolean | null;
  leaseOwnership: "none" | "owned" | "unknown" | "conflict";
  provider?: AgentBackendId;
  fallbackNativeProvider?: AgentBackendId;
  /** Confirmed migration targets for this host and account. Use null for a temporary outage or unknown availability. */
  availableNativeProviders: readonly AgentBackendId[] | null;
});

export type LegacyTmuxMigrationDecision = BotSessionIdentity & (
  | { outcome: "already_native" }
  | { outcome: "rebind_native_same_provider" | "switch_provider_clean_start"; targetProvider: AgentBackendId }
  | { outcome: "preserve_active_until_idle"; reason: "active_execution" | "running_process" | "unreachable" | "provider_unknown" }
  | { outcome: "quarantine_dirty_worktree"; reason: "worktree_not_clean" | "lease_not_owned"; requiresUserDecision: true }
  | { outcome: "archive_orphan_tmux"; reason: "conversation_archived" | "session_missing" | "unsupported_provider" }
);

/** Advisory only. Even an archive applies to the Bot binding and keeps history read-only. */
export function classifyLegacyTmuxMigration(input: LegacyTmuxMigrationInput): LegacyTmuxMigrationDecision {
  const { botId, sessionId } = input;
  if (!botId?.trim() || !sessionId?.trim()) throw new Error("Expected a Bot-managed session");
  const session = { botId, sessionId };
  if (input.transport === "native") return { ...session, outcome: "already_native" };

  // Activity wins over stale archive, lease and presence observations. Re-probe after it drains.
  if (input.hasActiveExecution || input.hasRunningProcess || input.tmuxSessionExists == null) {
    const reason = input.hasActiveExecution ? "active_execution" : input.hasRunningProcess ? "running_process" : "unreachable";
    return { ...session, outcome: "preserve_active_until_idle", reason };
  }
  if (input.worktreeDirty !== false || (input.leaseOwnership !== "none" && input.leaseOwnership !== "owned")) {
    return {
      ...session, outcome: "quarantine_dirty_worktree", requiresUserDecision: true,
      reason: input.worktreeDirty !== false ? "worktree_not_clean" : "lease_not_owned",
    };
  }
  if (input.conversationArchived || !input.tmuxSessionExists) {
    return { ...session, outcome: "archive_orphan_tmux", reason: input.conversationArchived ? "conversation_archived" : "session_missing" };
  }
  const { provider, fallbackNativeProvider, availableNativeProviders } = input;
  if (!availableNativeProviders) return { ...session, outcome: "preserve_active_until_idle", reason: "provider_unknown" };
  if (provider?.trim() && availableNativeProviders.includes(provider)) {
    return { ...session, outcome: "rebind_native_same_provider", targetProvider: provider };
  }
  if (fallbackNativeProvider?.trim() && availableNativeProviders.includes(fallbackNativeProvider)) {
    return { ...session, outcome: "switch_provider_clean_start", targetProvider: fallbackNativeProvider };
  }
  return { ...session, outcome: "archive_orphan_tmux", reason: "unsupported_provider" };
}

export function planBatchMigration(sessions: readonly LegacyTmuxMigrationInput[]) {
  const groups: Record<LegacyTmuxMigrationDecision["outcome"], LegacyTmuxMigrationDecision[]> = {
    already_native: [], rebind_native_same_provider: [], switch_provider_clean_start: [],
    preserve_active_until_idle: [], quarantine_dirty_worktree: [], archive_orphan_tmux: [],
  };
  for (const session of sessions) {
    const decision = classifyLegacyTmuxMigration(session);
    groups[decision.outcome].push(decision);
  }
  return {
    groups,
    summary: {
      total: sessions.length,
      alreadyNative: groups.already_native.length,
      readyToMigrate: groups.rebind_native_same_provider.length + groups.switch_provider_clean_start.length,
      preserved: groups.preserve_active_until_idle.length,
      requiresUserDecision: groups.quarantine_dirty_worktree.length,
      archiveOnly: groups.archive_orphan_tmux.length,
    },
  };
}

export type ExecutionRunKind = NonNullable<ExecutionRecord["runKind"]>;

export function deriveExecutionRunKind(input: {
  mode?: ExecutionMode;
  hasTaskRun?: boolean;
  hasWorkerJob?: boolean;
  explicitRunKind?: ExecutionRunKind;
}): ExecutionRunKind {
  if (input.explicitRunKind) return input.explicitRunKind;
  if (input.hasWorkerJob) return "worker";
  if (input.hasTaskRun) return "task";
  // Executions predating chat have no mode and were all supervised.
  return input.mode === "chat" ? "turn" : "legacy_supervised";
}

type LegacyExecutionInput = Partial<Pick<ExecutionRecord,
  "mode" | "state" | "waitingFor" | "runKind" | "pauseReason" | "requiresUserDecision"
>> & {
  waiting_for?: WaitingFor | null;
  hasTaskRun?: boolean;
  hasWorkerJob?: boolean;
  workerJobId?: string | null;
};

/** Only additive metadata may cross this boundary. The legacy store owns mode, state and waiting_for. */
export function projectLegacyExecutionMetadata(
  execution: LegacyExecutionInput,
  taskRun?: Pick<TaskRun, "state"> & Partial<Pick<TaskRun, "pauseReason">>,
): { runKind: ExecutionRunKind; pauseReason?: string; requiresUserDecision?: boolean } {
  if (taskRun) {
    const { runKind, pauseReason, requiresUserDecision } = projectTaskRunToLegacyExecution(taskRun);
    return { runKind, ...(pauseReason != null ? { pauseReason } : {}), requiresUserDecision };
  }
  const runKind = deriveExecutionRunKind({
    mode: execution.mode, explicitRunKind: execution.runKind, hasTaskRun: execution.hasTaskRun,
    hasWorkerJob: execution.hasWorkerJob || Boolean(execution.workerJobId),
  });
  let { pauseReason, requiresUserDecision } = execution;
  if (execution.state === "waiting_approval") {
    pauseReason ??= "approval";
    requiresUserDecision ??= true;
  } else if (execution.state === "waiting_user") {
    pauseReason ??= execution.waitingFor ?? execution.waiting_for ?? "user";
    requiresUserDecision ??= !["paused", "usage_limit", "event"].includes(pauseReason);
  }
  return {
    runKind,
    ...(pauseReason != null ? { pauseReason } : {}),
    ...(requiresUserDecision != null ? { requiresUserDecision } : {}),
  };
}
