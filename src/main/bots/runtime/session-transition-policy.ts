import type { MessageAttachment, ReasoningEffort } from "../../../shared/bot-contracts";
import type { TurnAcceptanceState, TurnModelSwitch, TurnRun } from "./turn-run-store";

type SelectionChange = "per_turn" | "session_control" | "restart_resume" | "unsupported";

export interface SessionSelectionCapabilities {
  modelChange: SelectionChange;
  effortChange: SelectionChange;
  resume: "supported" | "negotiated" | "unsupported";
  enforcesReadOnly: boolean;
  warmPool: boolean;
  images: boolean;
  reportsContextUsage: boolean;
}

// Both native launchers currently fingerprint model and effort. Only a probed
// adapter that can override them on turn/start should advertise per_turn.
const nativeDefaults = {
  modelChange: "restart_resume", effortChange: "restart_resume", resume: "supported",
  enforcesReadOnly: true, warmPool: true, images: true, reportsContextUsage: false,
} as const;

export const DEFAULT_BACKEND_CAPABILITIES = {
  codex: { ...nativeDefaults },
  claude: { ...nativeDefaults },
  acp: {
    modelChange: "session_control", effortChange: "session_control", resume: "negotiated",
    enforcesReadOnly: false, warmPool: false, images: false, reportsContextUsage: false,
  },
} as const satisfies Record<string, SessionSelectionCapabilities>;

export interface ModelSelection {
  provider: string;
  model?: string;
  effort?: ReasoningEffort;
}

export interface SessionConfig extends ModelSelection {
  principalId: string;
  sessionSlot: string;
  hostId: string;
  location?: "local" | "ssh";
  cwd: string;
  accountId?: string;
  continuationKey?: string;
  readOnly: boolean;
  autoMode?: boolean;
  fullAccess?: boolean;
  mcpGrantEpoch?: number;
  envVersion?: string | number;
  preambleRevision?: string;
}

export interface SessionSnapshot extends SessionConfig {
  inTerminal?: boolean;
  acceptanceState?: TurnAcceptanceState;
}

export interface SessionRequest extends SessionConfig {
  available?: boolean;
  hasImages?: boolean;
  returnFromTerminal?: boolean;
  /** From the target model catalogue, when available. */
  supportedEfforts?: readonly ReasoningEffort[];
}

export type SessionTransitionAction =
  | { action: "reject"; reasonCode: "SESSION_IN_TERMINAL" | "BACKEND_CAPABILITY_UNSUPPORTED" }
  | { action: "reconcile_required"; reasonCode: "TURN_ACCEPTANCE_UNKNOWN" }
  | { action: "evict_and_isolated_fresh"; reasonCode: "NEW_SESSION" | "SECURITY_SCOPE_CHANGED" }
  | { action: "evict_and_fresh_with_handoff"; reasonCode: "CONTINUATION_CHANGED" | "RESUME_UNSUPPORTED" }
  | { action: "evict_and_resume"; reasonCode: "RUNTIME_CHANGED" | "SELECTION_CHANGED" }
  | { action: "apply_on_next_turn" | "switch_model_in_session"; reasonCode: "SELECTION_CHANGED" }
  | { action: "reuse"; reasonCode: "UNCHANGED" | "PREAMBLE_CHANGED" };

function sameScope(a: SessionConfig, b: SessionConfig): boolean {
  return a.principalId === b.principalId && a.sessionSlot === b.sessionSlot;
}

function supportsRequest(current: SessionConfig | null, request: SessionRequest, capabilities: SessionSelectionCapabilities): boolean {
  if (request.available === false || (request.readOnly && !capabilities.enforcesReadOnly)) return false;
  if (request.hasImages && (!capabilities.images || request.location === "ssh")) return false;
  const sameProvider = current?.provider === request.provider;
  if (capabilities.modelChange === "unsupported" && request.model !== (sameProvider ? current.model : undefined)) return false;
  if (capabilities.effortChange === "unsupported" &&
      ((request.effort ?? "auto") !== "auto" || (sameProvider && (current.effort ?? "auto") !== "auto"))) return false;
  if (request.effort && request.effort !== "auto") {
    if (request.supportedEfforts && !request.supportedEfforts.includes(request.effort)) return false;
  }
  return true;
}

/** The caller applies this decision at the turn boundary, after any required eviction proof. */
export function decideSessionTransition(
  current: SessionSnapshot | null,
  requested: SessionRequest,
  capabilities: SessionSelectionCapabilities,
): SessionTransitionAction {
  if (current?.inTerminal) return { action: "reject", reasonCode: "SESSION_IN_TERMINAL" };
  if (current?.acceptanceState === "sent_unknown") {
    return { action: "reconcile_required", reasonCode: "TURN_ACCEPTANCE_UNKNOWN" };
  }
  if (!supportsRequest(current, requested, capabilities)) return { action: "reject", reasonCode: "BACKEND_CAPABILITY_UNSUPPORTED" };
  if (!current) return { action: "evict_and_isolated_fresh", reasonCode: "NEW_SESSION" };
  if (!sameScope(current, requested)) return { action: "evict_and_isolated_fresh", reasonCode: "SECURITY_SCOPE_CHANGED" };
  if (current.provider !== requested.provider || current.accountId !== requested.accountId ||
      current.hostId !== requested.hostId || current.cwd !== requested.cwd ||
      current.continuationKey !== requested.continuationKey || current.location !== requested.location) {
    return { action: "evict_and_fresh_with_handoff", reasonCode: "CONTINUATION_CHANGED" };
  }

  // A combined change must satisfy both dimensions, even if a permission
  // change already requires restarting the process.
  const changes: SelectionChange[] = [];
  if (current.model !== requested.model) changes.push(capabilities.modelChange);
  if ((current.effort ?? "auto") !== (requested.effort ?? "auto")) changes.push(capabilities.effortChange);

  const restart = requested.returnFromTerminal || current.readOnly !== requested.readOnly ||
    Boolean(current.autoMode) !== Boolean(requested.autoMode) || Boolean(current.fullAccess) !== Boolean(requested.fullAccess) ||
    current.mcpGrantEpoch !== requested.mcpGrantEpoch || current.envVersion !== requested.envVersion;
  if (restart || changes.includes("restart_resume")) {
    if (capabilities.resume === "unsupported") return { action: "evict_and_fresh_with_handoff", reasonCode: "RESUME_UNSUPPORTED" };
    return { action: "evict_and_resume", reasonCode: restart ? "RUNTIME_CHANGED" : "SELECTION_CHANGED" };
  }
  if (changes.includes("session_control")) return { action: "switch_model_in_session", reasonCode: "SELECTION_CHANGED" };
  if (changes.length) return { action: "apply_on_next_turn", reasonCode: "SELECTION_CHANGED" };
  return { action: "reuse", reasonCode: current.preambleRevision === requested.preambleRevision ? "UNCHANGED" : "PREAMBLE_CHANGED" };
}

export interface QueuedFollowItem {
  /** Security and workspace snapshot captured when this item entered the FIFO. */
  enqueuedConfig: SessionConfig;
  explicitPin?: Partial<ModelSelection> & { readOnly?: boolean; replyToExecutionId?: string };
  text?: string;
  controlKind?: "message" | "slash_new" | "slash_model" | "approval_reply" | "answer";
  replyToExecutionId?: string;
  attachments?: readonly Pick<MessageAttachment, "kind">[];
  attachmentDeliveryState?: "pending" | "dispatching" | "accepted" | "consumed" | "unknown";
}

export type QueuedFollowDecision =
  | { action: "follow" | "preserve"; config: SessionConfig }
  | { action: "pause"; reason: "SECURITY_SCOPE_CHANGED" | "HOST_CHANGED" | "ACCOUNT_CHANGED" | "CWD_CHANGED"
    | "PERMISSION_EXPANDED" | "GRANT_CHANGED" | "PROVIDER_CHANGED" | "CONTINUATION_CHANGED" | "ENVIRONMENT_CHANGED"
    | "DELIVERY_UNCONFIRMED" | "BACKEND_CAPABILITY_UNSUPPORTED" };

/** Resolve one FIFO head only. Capabilities must describe the effective (possibly pinned) target. */
export function evaluateQueuedFollow(
  item: QueuedFollowItem,
  sessionConfig: SessionConfig,
  capabilities: SessionSelectionCapabilities,
): QueuedFollowDecision {
  const before = item.enqueuedConfig;
  if (item.attachmentDeliveryState === "unknown") return { action: "pause", reason: "DELIVERY_UNCONFIRMED" };
  if (!sameScope(before, sessionConfig)) return { action: "pause", reason: "SECURITY_SCOPE_CHANGED" };
  if (before.hostId !== sessionConfig.hostId || before.location !== sessionConfig.location) return { action: "pause", reason: "HOST_CHANGED" };
  if (before.accountId !== sessionConfig.accountId) return { action: "pause", reason: "ACCOUNT_CHANGED" };
  if (before.cwd !== sessionConfig.cwd) return { action: "pause", reason: "CWD_CHANGED" };
  if ((before.readOnly && !sessionConfig.readOnly) || (!before.autoMode && sessionConfig.autoMode) ||
      (!before.fullAccess && sessionConfig.fullAccess)) return { action: "pause", reason: "PERMISSION_EXPANDED" };
  // A changed grant epoch alone cannot prove that scopes only shrank.
  if (before.mcpGrantEpoch !== sessionConfig.mcpGrantEpoch) return { action: "pause", reason: "GRANT_CHANGED" };
  if (before.envVersion !== sessionConfig.envVersion) return { action: "pause", reason: "ENVIRONMENT_CHANGED" };
  // An opaque account fingerprint can change without changing the displayed account id.
  if (before.provider === sessionConfig.provider && before.continuationKey !== sessionConfig.continuationKey) {
    return { action: "pause", reason: "CONTINUATION_CHANGED" };
  }

  const pin = item.explicitPin;
  const preserve = Boolean(pin || item.replyToExecutionId || (item.controlKind && item.controlKind !== "message") ||
    /^\s*\/(new|model)(?:\s|$)/u.test(item.text ?? "") ||
    item.attachments?.some(({ kind }) => kind === "task" || kind === "stage"));
  if (!preserve && before.provider !== sessionConfig.provider) return { action: "pause", reason: "PROVIDER_CHANGED" };

  // Preserve the original selection, never a superseded write grant.
  const config = preserve ? {
    ...sessionConfig,
    provider: pin?.provider ?? before.provider,
    model: pin?.model ?? before.model,
    effort: pin?.effort ?? before.effort,
    readOnly: sessionConfig.readOnly || Boolean(pin?.readOnly),
    continuationKey: pin?.provider && pin.provider !== before.provider ? undefined : before.continuationKey,
  } : sessionConfig;
  const hasImages = item.attachments?.some(({ kind }) => kind === "image");
  if (!supportsRequest(before, { ...config, hasImages }, capabilities)) {
    return { action: "pause", reason: "BACKEND_CAPABILITY_UNSUPPORTED" };
  }
  return { action: preserve ? "preserve" : "follow", config };
}

/** Accept persisted turn rows or their effective selection projection. */
export type EffectiveTurn = (Pick<TurnRun, "effectiveProvider" | "effectiveModel" | "effectiveEffort"> | ModelSelection) & {
  turnId?: string;
  acceptanceState?: TurnAcceptanceState;
};

function selection(turn: EffectiveTurn): TurnModelSwitch["from"] {
  if ("effectiveProvider" in turn) {
    return { provider: turn.effectiveProvider, model: turn.effectiveModel ?? undefined, effort: turn.effectiveEffort ?? undefined };
  }
  return { provider: turn.provider, model: turn.model, effort: turn.effort };
}

/** Compare visible turns, never a pending target_* edit. Persist once under the current turnId. */
export function computeModelSwitch(previousTurn: EffectiveTurn | null | undefined, currentConfig: EffectiveTurn): TurnModelSwitch | undefined {
  if (!previousTurn || (previousTurn.turnId && previousTurn.turnId === currentConfig.turnId)) return undefined;
  if ([previousTurn, currentConfig].some(turn => turn.acceptanceState === "not_sent" || turn.acceptanceState === "sent_unknown")) return undefined;
  const from = selection(previousTurn);
  const to = selection(currentConfig);
  if (from.provider === to.provider && from.model === to.model && (from.effort ?? "auto") === (to.effort ?? "auto")) return undefined;
  return { from, to };
}

const backgroundStatus = {
  confirmed_stopped: "已确认停止",
  still_running: "仍在运行",
  disconnected: "已失联，需重新连接确认进度",
  unknown: "状态未知，需先核实执行结果",
  confirmed_completed: "已确认完成",
  partial_external_side_effect: "可能已产生部分外部副作用，重试前需核对",
} as const;

export interface RestartBackgroundNote {
  label: string;
  status: keyof typeof backgroundStatus;
}

export function formatRestartBackgroundNote(items: readonly RestartBackgroundNote[]): string {
  return items.map(({ label, status }) => `- ${label}（${backgroundStatus[status]}）`).join("\n");
}
