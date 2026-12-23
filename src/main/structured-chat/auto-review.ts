import type { BrainProvider } from "../../shared/bot-contracts";
import type { ChatEvent, StructuredChatAgent } from "../../shared/structured-chat";
import { AUTO_CONSECUTIVE_LIMIT, AUTO_TOTAL_LIMIT, autoModeShortcut } from "../executions/auto-mode";
import type { ActionReview, ReviewActionInput } from "../executions/BotBrain";

const MAX_USER_INSTRUCTIONS = 12;
const MAX_INSTRUCTION_CHARS = 2_000;

export type StructuredAutoReviewerFn = (input: ReviewActionInput) => Promise<ActionReview>;

export interface AutoReviewRequest {
  tool?: string;
  toolInput?: Record<string, unknown>;
  shellCommand?: string;
  requestCwd?: string;
  hasExtraPermissions?: boolean;
  permissionDetail?: string;
  actionDescription: string;
  cwd: string;
  instructions: string[];
  agent: StructuredChatAgent;
  reviewAction?: StructuredAutoReviewerFn;
}

export type AutoReviewVerdict =
  | { decision: "allow"; reason?: string }
  | { decision: "deny"; reason?: string }
  | { decision: "ask"; handoffReason?: string };

const BRAIN_PROVIDER_AGENTS = new Set<BrainProvider>([
  "claude",
  "codex",
  "antigravity",
  "gemini",
  "opencode",
  "deepseek",
]);

export function brainProviderForChatAgent(agent: StructuredChatAgent): BrainProvider | undefined {
  return BRAIN_PROVIDER_AGENTS.has(agent as BrainProvider) ? (agent as BrainProvider) : undefined;
}

/** Generated handoff compaction prompts carry prior assistant conclusions, not direct human instructions. */
export function isGeneratedHandoffPrompt(text: string): boolean {
  const trimmed = text.trimStart();
  return /^#\s*Handoff Compaction\b/iu.test(trimmed) || trimmed.startsWith("<!-- moshi:handoff -->");
}

/** Collects recent human user turns from a structured chat timeline for classifier intent context. */
export function recentUserInstructions(events: readonly ChatEvent[]): string[] {
  const userTexts: string[] = [];
  for (const event of events) {
    if (event.kind !== "user") continue;
    const text = event.text.trim();
    if (!text || isGeneratedHandoffPrompt(text)) continue;
    userTexts.push(text.length > MAX_INSTRUCTION_CHARS ? `${text.slice(0, MAX_INSTRUCTION_CHARS - 1)}…` : text);
  }
  return userTexts.slice(-MAX_USER_INSTRUCTIONS);
}

/**
 * Aligns Structured Chat (ACP & Codex) Auto mode with Claude Auto / Bot Auto:
 * 1) Fast deterministic shortcut (`autoModeShortcut`) for routine workspace reads/edits/read-only commands.
 * 2) Silent, concurrent LLM classification via `BotBrain.reviewAction` using recent user messages.
 * 3) Deterministic serialized commit boundary enforcing Claude Auto's 3-consecutive / 20-total refusal caps.
 * 4) Fail-closed handoff to the user whenever the classifier is unavailable, errors, or hits a refusal cap.
 */
export class StructuredChatAutoReviewer {
  private consecutiveRefusals = 0;
  private totalRefusals = 0;
  private commitTail: Promise<void> = Promise.resolve();

  resetConsecutive(): void {
    this.consecutiveRefusals = 0;
  }

  private serializeCommit<T>(work: () => T): Promise<T> {
    const next = this.commitTail.catch(() => undefined).then(work);
    const tail = next.then(() => undefined, () => undefined);
    this.commitTail = tail;
    return next;
  }

  async evaluate(request: AutoReviewRequest): Promise<AutoReviewVerdict> {
    const shortcut = autoModeShortcut(
      request.tool,
      request.toolInput,
      request.cwd,
      request.shellCommand,
      {
        ...(request.requestCwd ? { requestCwd: request.requestCwd } : {}),
        ...(request.hasExtraPermissions ? { hasExtraPermissions: true } : {}),
      },
    );
    if (shortcut === "allow") {
      await this.serializeCommit(() => {
        this.consecutiveRefusals = 0;
      });
      return { decision: "allow" };
    }

    // Check refusal caps before spending a classifier call.
    const precheck = await this.serializeCommit((): AutoReviewVerdict | undefined => {
      if (this.consecutiveRefusals >= AUTO_CONSECUTIVE_LIMIT) {
        return { decision: "ask", handoffReason: `Auto 已连续拒绝 ${AUTO_CONSECUTIVE_LIMIT} 次，这次交给你决定。` };
      }
      if (this.totalRefusals >= AUTO_TOTAL_LIMIT) {
        this.totalRefusals = 0;
        return { decision: "ask", handoffReason: `Auto 在这段对话里已拒绝 ${AUTO_TOTAL_LIMIT} 次，这次交给你决定。` };
      }
      return undefined;
    });
    if (precheck) return precheck;

    if (!request.reviewAction) {
      return { decision: "ask" };
    }

    const provider = brainProviderForChatAgent(request.agent);
    const effectiveCwd = request.requestCwd?.trim() || request.cwd;
    const actionParts = [request.actionDescription];
    if (request.requestCwd && request.requestCwd !== request.cwd) {
      actionParts.push(`请求工作目录：${request.requestCwd}（原工作区：${request.cwd}）`);
    }
    if (request.hasExtraPermissions) {
      actionParts.push(request.permissionDetail
        ? `额外权限请求：${request.permissionDetail}`
        : "额外权限请求：超出默认工作区权限");
    }
    let review: ActionReview;
    try {
      review = await request.reviewAction({
        botName: request.agent,
        task: request.instructions.at(-1) ?? "",
        action: actionParts.filter(Boolean).join("\n"),
        cwd: effectiveCwd,
        instructions: request.instructions,
        ...(provider ? { provider } : {}),
      });
    } catch {
      return { decision: "ask", handoffReason: "Auto 审查没有完成，这次交给你决定。" };
    }

    // Re-check refusal limits atomically BEFORE accepting an allowing verdict so concurrent
    // classifications cannot allow an action after refusal caps were already reached.
    return this.serializeCommit((): AutoReviewVerdict => {
      if (this.consecutiveRefusals >= AUTO_CONSECUTIVE_LIMIT) {
        return { decision: "ask", handoffReason: `Auto 已连续拒绝 ${AUTO_CONSECUTIVE_LIMIT} 次，这次交给你决定。` };
      }
      if (this.totalRefusals >= AUTO_TOTAL_LIMIT) {
        this.totalRefusals = 0;
        return { decision: "ask", handoffReason: `Auto 在这段对话里已拒绝 ${AUTO_TOTAL_LIMIT} 次，这次交给你决定。` };
      }
      if (review.allow) {
        this.consecutiveRefusals = 0;
        return { decision: "allow", ...(review.reason ? { reason: review.reason } : {}) };
      }
      this.consecutiveRefusals += 1;
      this.totalRefusals += 1;
      return { decision: "deny", ...(review.reason ? { reason: review.reason } : {}) };
    });
  }
}
