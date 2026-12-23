import type { Language } from "../../shared/contracts";
import { reviewRoundLimit, reviewSpecTemplates, type CrossReview } from "../../shared/execution-contracts";
import type { ProviderAccountLaunchEnv } from "../../shared/provider-accounts";
import type { AgentBackend, AgentEvent, AgentLocation } from "../agents/agent-backend";
import { readOnlyAgentNote } from "./read-only";

export interface ReviewRequest {
  language?: Language;
  location: AgentLocation;
  cwd: string;
  accountEnv?: ProviderAccountLaunchEnv;
  accountLabel?: string;
  sessionId?: string;
  goal: string;
  plan?: string;
  /** What the writing Agent said it did. */
  claim: string;
  /** The writing Agent, so the reviewer knows whose work it reads. */
  author: string;
  /** The commit the work started from, when it ran in its own worktree. */
  base?: string;
  /** The user's cross-review rules: how to grade findings and which must be fixed. */
  spec?: string;
  signal: AbortSignal;
  onSession?(sessionId: string): void;
  onEvent?(key: string, event: AgentEvent): void;
}

/**
 * Asks another vendor's Agent, read-only, to review the changes a task made. Like the inspector,
 * writes and network are refused before they run and the rest is approved without asking anyone.
 */
export async function reviewChanges(backend: AgentBackend, request: ReviewRequest): Promise<CrossReview> {
  const { language } = request;
  if (!backend.capabilities.enforcesReadOnly) throw new Error((language === "en" ? `${backend.label} cannot enforce read-only access and cannot run this review.` : `${backend.label} 不能强制只读，不能用来审核`));
  const result = await backend.run({
    location: request.location,
    cwd: request.cwd,
    ...(request.location.kind === "local" ? {
      ...(request.accountEnv ? { accountEnv: request.accountEnv } : {}),
      ...(request.accountLabel ? { accountLabel: request.accountLabel } : {}),
    } : {}),
    prompt: reviewPrompt(request),
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
    readOnly: true,
    signal: request.signal,
    approve: async () => true,
    ask: async () => ({}),
    ...(request.onSession ? { onSession: request.onSession } : {}),
    ...(request.onEvent ? { onEvent: request.onEvent } : {}),
  });
  return { backend: backend.id, sessionId: result.sessionId, ...parseReview(result.text, language) };
}

export function reviewPrompt(request: Pick<ReviewRequest, "goal" | "plan" | "claim" | "author" | "base" | "spec" | "language">): string {
  const { language } = request;
  const spec = request.spec && localizedReviewSpec(request.spec, language);
  return [
    (language === "en" ? `You are Moshi Bot's cross-reviewer. Review the code changes ${request.author} just completed. You may read files and run read-only commands. Do not change anything.` : `你是 Moshi Bot 的交叉审核员，审核 ${request.author} 刚完成的代码改动。你在只读模式下运行：只能读文件、运行只读命令，不能修改任何东西。`),
    (language === "en" ? `Task goal: ${request.goal}` : `任务目标：${request.goal}`),
    ...(request.plan ? [(language === "en" ? `Execution plan:\n${request.plan}` : `执行方案：\n${request.plan}`)] : []),
    (language === "en" ? `${request.author}'s completion report:\n${request.claim}` : `${request.author} 的完成说明：\n${request.claim}`),
    request.base
      ? (language === "en" ? `The changes are in an isolated worktree based on ${request.base}. Run git diff ${request.base} and git status, check untracked files, then read the relevant files.` : `改动在独立 worktree 里，起点提交是 ${request.base}。先运行 \`git diff ${request.base}\` 和 \`git status\` 看全部改动（包括未跟踪的新文件），再读相关文件。`)
      : (language === "en" ? "Run `git status` and `git diff`, check untracked files, then read the relevant files." : "先运行 `git status` 和 `git diff` 看改动（包括未跟踪的新文件），再读相关文件。"),
    (language === "en" ? "Check whether the changes meet the goal. Look for the wrong change location, work outside scope, missing edge cases or error handling, and gaps in test coverage. Acceptance checks already passed. Report evidence-backed problems and skip style preferences." : "请判断改动是否完成了任务目标，重点看：是否改错地方、是否超出范围、是否遗漏边界情况或明显的错误处理、测试是否真的覆盖了改动。验收命令已经通过，不用重复运行测试；只指出能用代码事实支撑的问题，不提风格偏好。"),
    ...(spec ? [(language === "en" ? `User's review specification (use it for severity and required fixes):\n${spec}` : `用户的交叉审核规范（按它给问题定级，决定哪些必须修；这里没说的照上面的要求）：\n${spec}`)] : []),
    readOnlyAgentNote(language),
    (language === "en" ? "Reply in English. End with exactly one JSON object on its own line, without a code fence:" : "回复的最后一行必须是一行 JSON，不要放在代码块里："),
    spec
      ? (language === "en" ? "{\"verdict\":\"approve|changes_requested|unsure\",\"findings\":\"List each finding with severity, file, and location. On approval, describe what you checked and any optional findings (up to 400 characters).\"}" : '{"verdict":"approve|changes_requested|unsure","findings":"每个问题标上级别（如 P0、P1），带文件和位置；通过时写你看了什么，以及不要求修的问题（400 字以内）"}')
      : (language === "en" ? "{\"verdict\":\"approve|changes_requested|unsure\",\"findings\":\"List concrete issues with file and location. On approval, describe what you checked (up to 400 characters).\"}" : '{"verdict":"approve|changes_requested|unsure","findings":"需要修改的具体问题，带文件和位置；通过时写你看了什么（400 字以内）"}'),
    spec
      ? (language === "en" ? "Use approve when the specification requires no fixes, changes_requested when it requires fixes, or unsure when you cannot assess the changes." : "approve：没有规范要求必须修的问题（只剩不要求修的也算通过）；changes_requested：有规范要求必须修的问题；unsure：无法判断（例如看不到改动）。")
      : (language === "en" ? "Use approve when the goal is met with no required fixes, changes_requested when fixes are required, or unsure when you cannot assess the changes." : "approve：改动完成了目标，没有需要修改的问题；changes_requested：有必须修改的问题；unsure：无法判断（例如看不到改动）。"),
  ].join("\n\n");
}

/** Reads the verdict from the last JSON object line; anything unreadable is "unsure", never "approve". */
export function parseReview(text: string, language?: Language): Pick<CrossReview, "verdict" | "findings"> {
  const lines = text.trim().split("\n").map((line) => line.trim()).filter(Boolean).reverse();
  for (const line of lines) {
    const start = line.indexOf("{");
    const end = line.lastIndexOf("}");
    if (start < 0 || end <= start) continue;
    try {
      const value = JSON.parse(line.slice(start, end + 1)) as Record<string, unknown>;
      if (value.verdict === "approve" || value.verdict === "changes_requested" || value.verdict === "unsure") {
        const findings = typeof value.findings === "string" && value.findings.trim() ? value.findings.trim().slice(0, 4_000) : (language === "en" ? "(The reviewer gave no explanation.)" : "（审核员没有给出说明）");
        return { verdict: value.verdict, findings };
      }
    } catch { /* not the verdict line */ }
  }
  return { verdict: "unsure", findings: (language === "en" ? `The reviewer did not return a readable verdict: ${text.trim().slice(-500) || "(empty reply)"}` : `审核员没有给出可读的结论：${text.trim().slice(-500) || "（空回复）"}`) };
}

/** Localize built-in review policies while preserving user-written specifications verbatim. */
export function localizedReviewSpec(spec: string, language?: Language): string {
  if (language !== "en") return spec;
  const template = reviewSpecTemplates.find((candidate) => candidate.text === spec);
  if (!template) return spec;
  const required = template.id === "p0" ? "P0" : template.id === "strict" ? "P0–P2" : "P0 and P1";
  return [
    "# Cross-review specification",
    `Required fixes: ${required}. List lower-severity findings without requiring changes.`,
    "- P0: Incorrect results, data loss, crashes, security issues, or test failures.",
    "- P1: Missing requirements, unhandled edge cases or errors, or changes outside the scope.",
    "- P2: Readability, naming, or duplicated code.",
    `Have another agent review after each round of fixes. Finish after approval with all required findings fixed. If findings remain after ${reviewRoundLimit(spec)} rounds, stop and ask the user to decide.`,
    "For each round, document the required findings, changes, verification, and any remaining work.",
  ].join("\n");
}
