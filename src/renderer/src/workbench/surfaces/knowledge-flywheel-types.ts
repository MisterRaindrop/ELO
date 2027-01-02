/**
 * TypeScript mirrors of the JSON contracts in `crates/elo-knowledge/src/pr_distill.rs`.
 * All struct fields use `#[serde(rename_all = "camelCase")]`.
 */

export type LessonCategory =
  | "bug-pattern"
  | "ci-fix"
  | "architecture"
  | "security"
  | "review-rule";

export type LessonSeverity = "low" | "medium" | "high";

export type PrDraftStatus = "pending_review";

export interface PrDistillFinding {
  title?: string;
  category?: LessonCategory;
  severity?: LessonSeverity;
  path?: string;
  summary: string;
  ruleMarkdown?: string;
}

export interface PrDistillCiFailure {
  job?: string;
  severity?: LessonSeverity;
  path?: string;
  summary: string;
  ruleMarkdown?: string;
}

export interface PrDistillComment {
  category?: LessonCategory;
  severity?: LessonSeverity;
  path?: string;
  body: string;
  ruleMarkdown?: string;
}

export interface PrDistillInput {
  repoPath: string;
  prNumber?: number;
  prUrl?: string;
  branch?: string;
  reviewFindings?: PrDistillFinding[];
  ciFailures?: PrDistillCiFailure[];
  inlineComments?: PrDistillComment[];
}

export interface DistilledLessonDraft {
  id: string;
  fingerprint: string;
  title: string;
  category: LessonCategory;
  severity: LessonSeverity;
  summary: string;
  ruleMarkdown: string;
  repoScope: string;
  fileGlobs: string[];
  sourcePrUrl?: string;
  createdAt: number;
  status: PrDraftStatus;
}

export interface RecallQuery {
  repoPath: string;
  changedFiles?: string[];
  queryText?: string;
  maxResults?: number;
}

export interface RecalledLesson {
  id: string;
  title: string;
  category: LessonCategory;
  severity: LessonSeverity;
  summary: string;
  ruleMarkdown: string;
  score: number;
  matchedFiles: string[];
}

export interface PrDistillSummaryResult {
  drafts: DistilledLessonDraft[];
  duplicatesSkipped?: number;
}

export type KnowledgeFlywheelInvoke = <T = unknown>(channel: string, payload?: unknown) => Promise<T>;

export const KNOWLEDGE_FLYWHEEL_RPC_METHODS = {
  distillPrReview: "knowledge.pr.distill",
  recallLessons: "knowledge.pr.recall",
} as const;

export const KNOWLEDGE_FLYWHEEL_IPC_CHANNELS = {
  prDistill: "knowledge:pr-distill",
  recall: "knowledge:recall",
} as const;

export function resolveKnowledgeInvoke(invoke?: KnowledgeFlywheelInvoke): KnowledgeFlywheelInvoke | undefined {
  if (invoke) return invoke;
  if (typeof window === "undefined") return undefined;
  if (typeof window.moshi?.invoke === "function") {
    return (channel, payload) => window.moshi.invoke(channel, payload);
  }
  const electronApi = (window as unknown as { electronAPI?: { invoke?: KnowledgeFlywheelInvoke } }).electronAPI;
  if (typeof electronApi?.invoke === "function") {
    return (channel, payload) => electronApi.invoke!(channel, payload);
  }
  return undefined;
}

export async function invokeKnowledgePrDistill(
  input: PrDistillInput,
  invoke?: KnowledgeFlywheelInvoke,
): Promise<DistilledLessonDraft[] | PrDistillSummaryResult> {
  const caller = resolveKnowledgeInvoke(invoke);
  if (!caller) {
    throw new Error("Knowledge distillation IPC unavailable");
  }
  return caller<DistilledLessonDraft[] | PrDistillSummaryResult>(
    KNOWLEDGE_FLYWHEEL_IPC_CHANNELS.prDistill,
    input,
  );
}

export async function invokeKnowledgeRecall(
  query: RecallQuery,
  invoke?: KnowledgeFlywheelInvoke,
): Promise<RecalledLesson[]> {
  const caller = resolveKnowledgeInvoke(invoke);
  if (!caller) return [];
  try {
    const result = await caller<{ lessons?: RecalledLesson[] } | null | undefined>(
      KNOWLEDGE_FLYWHEEL_IPC_CHANNELS.recall,
      query,
    );
    return Array.isArray(result?.lessons) ? result.lessons : [];
  } catch {
    return [];
  }
}

/**
 * Formats recalled lessons as a single Markdown fence that their contents cannot close,
 * mirroring `format_recalled_lessons_prompt` in `crates/elo-knowledge/src/pr_distill.rs`.
 */
export function formatRecalledLessonsPrompt(lessons: readonly RecalledLesson[]): string {
  if (lessons.length === 0) return "";
  const blocks: string[] = [];
  for (const lesson of lessons) {
    const title = lesson.title.replace(/[\r\n]+/gu, " ").trim();
    const lines = [
      `### ${title} (${lesson.category} · ${lesson.severity})`,
      "",
      lesson.summary.trim(),
    ];
    if (lesson.matchedFiles.length > 0) {
      lines.push("", `Matched files: ${lesson.matchedFiles.join(", ")}`);
    }
    if (lesson.ruleMarkdown.trim()) {
      lines.push("", lesson.ruleMarkdown.trim());
    }
    blocks.push(lines.join("\n"));
  }
  const markdown = blocks.join("\n\n");
  let fenceLength = 3;
  for (const match of markdown.matchAll(/`+/gu)) {
    fenceLength = Math.max(fenceLength, match[0].length + 1);
  }
  const fence = "`".repeat(fenceLength);
  return `## Relevant approved knowledge\n\n${fence}markdown\n${markdown}\n${fence}`;
}
