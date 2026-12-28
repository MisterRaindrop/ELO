// Unified Chat Interaction V2 contract across Antigravity (ACP), Claude (Agent SDK),
// Codex (app-server), and Daily / GPT chats.
// Shared between main, preload, and renderer so legacy V1 prompts and rich V2 interactions
// render through one consistent Agy-style UI without forging unsupported upstream capabilities.

export type ChatInteractionTransport = "claude-sdk" | "codex" | "acp" | "api" | "terminal";

export interface ChatInteractionSource {
  agent: string;
  transport: ChatInteractionTransport;
  turnId?: string;
  toolCallId?: string;
}

export interface ChatOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
  preview?: string;
}

export interface ChatQuestion {
  id: string;
  header?: string;
  question: string;
  options: readonly ChatOption[];
  selection: "single" | "multiple" | "text";
  allowOther: boolean;
  isSecret: boolean;
  required: boolean;
  minSelections?: number;
  maxSelections?: number;
  maxLength?: number;
  placeholder?: string;
}

export type ChatArtifactKind = "markdown" | "text" | "diff" | "html" | "image";

export type ChatArtifactReviewState = "pending" | "approved" | "revision_requested" | "superseded";

export interface ChatArtifact {
  id: string;
  revision: string;
  title: string;
  fileName?: string;
  path?: string;
  mimeType: string;
  kind: ChatArtifactKind;
  /** Optional reference used to read full content on demand. */
  contentRef?: string;
  /** Inline content (bounded) for fast preview or sandboxed HTML rendering. */
  inlineContent?: string;
  summary?: string;
  userFacing?: boolean;
  requestFeedback?: boolean;
  reviewState?: ChatArtifactReviewState;
  toolCallId?: string;
  truncated?: boolean;
}

export interface ChatApprovalCommand {
  display: string;
  executable?: string;
  args?: readonly string[];
  cwd?: string;
  reason?: string;
  kind?: string;
  networkHost?: string;
  extraPermissions?: readonly string[];
}

export interface ChatApprovalDiff {
  path: string;
  newPath?: string;
  kind?: "create" | "modify" | "delete" | "rename";
  oldText?: string;
  newText?: string;
  unifiedDiff?: string;
  truncated?: boolean;
}

export interface ChatPermissionScopeGroup {
  scope: string;
  entries: readonly string[];
}

export type ChatDecisionEffect = "allow" | "deny" | "revise" | "continue" | "cancel";
export type ChatDecisionScope = "once" | "session" | "persistent";

export interface ChatDecision {
  id: string;
  label: string;
  description?: string;
  effect: ChatDecisionEffect;
  scope?: ChatDecisionScope;
  comment: "none" | "optional" | "required";
  recommended?: boolean;
  /** When true, initial keyboard focus lands on this decision (e.g. Claude defaultToNo). */
  defaultFocus?: boolean;
  /** When true, prevent bare Enter / single-key shortcuts from approving. */
  requiresConfirmation?: boolean;
}

export interface ChatTestPlanItem {
  id: string;
  title: string;
  status: "proposed" | "running" | "passed" | "failed" | "skipped";
}

export interface ChatInteractionBase {
  id: string;
  revision: number;
  source: ChatInteractionSource;
  title: string;
  detail?: string;
  createdAt?: string;
  expiresAt?: string;
}

export type ChatQuestionInteraction = ChatInteractionBase & {
  kind: "question";
  questions: readonly ChatQuestion[];
  submission: "batch" | "sequential";
  canSkip: boolean;
  canDecline?: boolean;
};

export type ChatPermissionInteraction = ChatInteractionBase & {
  kind: "permission";
  category?: "command" | "fileChange" | "permissions" | "mcpTool" | "generic";
  command?: ChatApprovalCommand;
  diffs?: readonly ChatApprovalDiff[];
  permissionsSummary?: readonly ChatPermissionScopeGroup[];
  mcpServer?: string;
  mcpTool?: string;
  truncated?: boolean;
  decisions: readonly ChatDecision[];
  requiresHuman?: boolean;
  allowApproveShortcut?: boolean;
};

export type ChatReviewInteraction = ChatInteractionBase & {
  kind: "review";
  artifact: ChatArtifact;
  files?: readonly ChatArtifact[];
  testPlan?: readonly ChatTestPlanItem[];
  decisions: readonly ChatDecision[];
  executionModes?: readonly string[];
  defaultAction?: "approve" | "revise";
};

export type ChatHandoffInteraction = ChatInteractionBase & {
  kind: "handoff";
  target: "terminal" | "full-chat";
  reason: string;
};

export type ChatInteraction =
  | ChatQuestionInteraction
  | ChatPermissionInteraction
  | ChatReviewInteraction
  | ChatHandoffInteraction;

export interface ChatQuestionAnswer {
  questionId: string;
  optionIds: readonly string[];
  otherText?: string;
  skipped?: boolean;
}

export type ChatInteractionAnswer =
  | {
      kind: "question";
      action?: "accept" | "decline" | "cancel";
      answers: readonly ChatQuestionAnswer[];
    }
  | {
      kind: "permission";
      decisionId: string;
      comment?: string;
    }
  | {
      kind: "review";
      decisionId: string;
      artifactRevision?: string;
      comment?: string;
      executionMode?: string;
    };

/** Structured outcome returned by an adapter's prompt answer callback so service receipts never guess by regex. */
export interface ChatPromptAnswerOutcome {
  effect: ChatDecisionEffect;
  scope?: ChatDecisionScope;
  answerLabel?: string;
  isSecret?: boolean;
}

export function isChatPromptAnswerOutcome(value: unknown): value is ChatPromptAnswerOutcome {
  return Boolean(
    value
    && typeof value === "object"
    && typeof (value as { effect?: unknown }).effect === "string",
  );
}

/** Live aggregated net diff for the active turn (e.g. Codex `turn/diff/updated`). */
export interface ChatTurnDiff {
  turnId: string;
  revision: number;
  unifiedDiff: string;
  partial?: boolean;
  updatedAt: string;
}

/** Minimal shape compatible with legacy ChatPrompt across shared and renderer modules. */
export interface LegacyChatPromptLike {
  id: string;
  kind: "permission" | "question";
  title: string;
  detail?: string;
  toolCallId?: string;
  options: ReadonlyArray<{ id: string; label: string; description?: string; recommended?: boolean }>;
  multiSelect?: boolean;
  allowsText?: boolean;
  interaction?: ChatInteraction;
}

function inferLegacyDecisionEffect(id: string, label: string): ChatDecisionEffect {
  const token = `${id} ${label}`.toLowerCase();
  if (/\b(?:cancel|abort)\b|停止|取消/u.test(token)) return "cancel";
  if (/\b(?:revise|replan)\b|继续规划|修改/u.test(token)) return "revise";
  if (/\b(?:reject|deny|decline)\b|拒绝/u.test(token)) return "deny";
  return "allow";
}

function inferLegacyDecisionScope(id: string, label: string): ChatDecisionScope | undefined {
  const token = `${id} ${label}`.toLowerCase();
  if (/always|persist|永久|始终/u.test(token)) return "persistent";
  if (/session|会话/u.test(token)) return "session";
  if (/once|一次/u.test(token)) return "once";
  return undefined;
}

/**
 * Normalizes any legacy V1 `ChatPrompt` into a `ChatInteraction` so the unified
 * `ChatInteractionDock` renders both legacy and V2 prompts identically.
 */
export function normalizeLegacyPromptToInteraction(
  prompt: LegacyChatPromptLike,
  agent = "agent",
): ChatInteraction {
  if (prompt.interaction) return prompt.interaction;

  const source: ChatInteractionSource = {
    agent,
    transport: agent === "claude" ? "claude-sdk" : agent === "codex" ? "codex" : "acp",
    ...(prompt.toolCallId ? { toolCallId: prompt.toolCallId } : {}),
  };

  if (prompt.options.length === 0 && !prompt.allowsText) {
    return {
      id: prompt.id,
      revision: 1,
      source,
      kind: "handoff",
      title: prompt.title,
      ...(prompt.detail ? { detail: prompt.detail } : {}),
      target: "terminal",
      reason: prompt.detail || prompt.title,
    };
  }

  if (prompt.kind === "question") {
    return {
      id: prompt.id,
      revision: 1,
      source,
      kind: "question",
      title: prompt.title,
      ...(prompt.detail ? { detail: prompt.detail } : {}),
      submission: "batch",
      canSkip: false,
      questions: [
        {
          id: prompt.id,
          ...(prompt.detail ? { header: prompt.detail } : {}),
          question: prompt.title,
          options: prompt.options.map((opt) => ({
            id: opt.id,
            label: opt.label,
            ...(opt.description ? { description: opt.description } : {}),
            ...(opt.recommended ? { recommended: true } : {}),
          })),
          selection: prompt.options.length === 0 ? "text" : prompt.multiSelect ? "multiple" : "single",
          allowOther: Boolean(prompt.allowsText),
          isSecret: false,
          required: true,
        },
      ],
    };
  }

  const decisions: ChatDecision[] = prompt.options.map((opt) => {
    const effect = inferLegacyDecisionEffect(opt.id, opt.label);
    const scope = effect === "allow" ? inferLegacyDecisionScope(opt.id, opt.label) : undefined;
    return {
      id: opt.id,
      label: opt.label,
      ...(opt.description ? { description: opt.description } : {}),
      effect,
      ...(scope ? { scope } : {}),
      comment: prompt.allowsText && (effect === "deny" || effect === "revise") ? "optional" : "none",
      ...(opt.recommended ? { recommended: true } : {}),
    };
  });

  return {
    id: prompt.id,
    revision: 1,
    source,
    kind: "permission",
    category: "generic",
    title: prompt.title,
    ...(prompt.detail ? { detail: prompt.detail } : {}),
    decisions,
    allowApproveShortcut: false,
  };
}
