/*
 * Adapted from Orca (https://github.com/stablyai/orca) 0f25432f:
 * src/shared/source-control/ai/generation/commit-message-prompt.ts (the diff budget and its fair
 * per-file truncation), commit-message-generation.ts (the commit prompt and the subject/body split),
 * commit-message-agent-output.ts (cleaning an Agent's answer) and
 * src/shared/source-control/ai/recipes/source-control-ai-actions.ts (rendering a command template).
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */

/** What Orca sends of a diff at most; the rest of each file is cut with a note saying how much. */
export const STAGED_DIFF_BYTE_BUDGET = 200_000;

export interface CommitMessageDraftContext {
  branch: string | null;
  /** `git diff --cached --name-status`. */
  stagedSummary: string;
  /** `git diff --cached --patch`; empty when it was too large to read. */
  stagedPatch: string;
}

/** Split at diff --git headers while retaining boundary newlines so concatenation exactly reproduces input. */
function splitDiffIntoFileSections(diff: string): string[] {
  const boundary = "\ndiff --git ";
  const sections: string[] = [];
  let start = 0;
  let next = diff.indexOf(boundary);
  while (next !== -1) {
    sections.push(diff.slice(start, next + 1));
    start = next + 1;
    next = diff.indexOf(boundary, start);
  }
  sections.push(diff.slice(start));
  return sections;
}

/** Clip to a budget, preferring whole lines unless one would consume most of the allowance; include an omission marker. */
function clipSectionOnLineBoundary(section: string, limit: number): string {
  if (section.length <= limit) return section;
  if (limit <= 0) return "";
  const markerFor = (omitted: number): string => `\n...(diff truncated, ${omitted} bytes omitted)\n`;
  let marker = markerFor(section.length);
  if (marker.length >= limit) return marker.slice(0, limit);
  const target = limit - marker.length;
  const lineBreak = section.lastIndexOf("\n", target);
  const cut = lineBreak > target / 2 ? lineBreak : target;
  marker = markerFor(section.length - cut);
  return `${section.slice(0, Math.min(cut, Math.max(0, limit - marker.length)))}${marker}`;
}

/** Redistribute unused per-file shares so one huge generated file cannot starve smaller human-authored changes. */
function allocateBudgetFairly(sizes: number[], budget: number): number[] {
  const alloc = sizes.map(() => 0);
  let active = sizes.map((_, index) => index);
  let remaining = budget;
  while (active.length > 0 && remaining > 0) {
    const share = Math.floor(remaining / active.length);
    if (share === 0) break;
    const stillActive: number[] = [];
    for (const index of active) {
      const need = sizes[index] - alloc[index];
      const grant = Math.min(need, share);
      alloc[index] += grant;
      remaining -= grant;
      if (grant < need) stillActive.push(index);
    }
    active = stillActive;
  }
  return alloc;
}

/** Share the budget across files and prefer line boundaries; an oversized file cannot crowd out the others. */
export function truncateDiffForPrompt(diff: string, budget: number = STAGED_DIFF_BYTE_BUDGET): string {
  if (diff.length <= budget) return diff;
  const sections = splitDiffIntoFileSections(diff);
  if (sections.length <= 1) return clipSectionOnLineBoundary(diff, budget);
  const allocations = allocateBudgetFairly(sections.map((section) => section.length), budget);
  return sections.map((section, index) => clipSectionOnLineBoundary(section, allocations[index])).join("");
}

export function limitSection(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n\n[truncated: ${value.length - maxChars} characters omitted]`;
}

export function buildCommitMessagePrompt(context: CommitMessageDraftContext, diffBudget?: number): string {
  // Oversized patches are omitted; use the file summary and tell the agent why.
  const patch = context.stagedPatch.trim()
    ? truncateDiffForPrompt(context.stagedPatch, diffBudget)
    : "(diff omitted — too large to read; infer the change from the staged file list above)";
  return [
    "You are generating a single git commit message.",
    "Return only the commit message text. Do not include a preamble, quotes, or code fences.",
    "",
    "Rules:",
    "- First line: imperative mood, <= 72 chars, no trailing period.",
    "- Optional body: blank line, then short wrapped bullet points or prose explaining WHY.",
    "- Capture the primary user-visible or developer-visible change.",
    "- Use only the staged changes below as context.",
    "- Do not include \"Co-authored-by\" or other git trailers.",
    "",
    `Branch: ${context.branch ?? "(detached)"}`,
    "",
    "Staged files:",
    limitSection(context.stagedSummary, 6_000),
    "",
    "Staged patch:",
    "```diff",
    patch,
    "```",
  ].join("\n");
}

/**
 * `{name}` and `{{name}}` placeholders take the named value; an unknown name stays as written.
 * One pass, so a value that itself contains braces is never expanded again.
 */
export function renderCommandTemplate(template: string, variables: Record<string, string | null | undefined>): string {
  return template.replace(
    /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}|\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}/g,
    (match, doubleName: string | undefined, singleName: string | undefined) => {
      const name = (doubleName ?? singleName) as string;
      // Only own keys are variables; inherited names such as constructor must remain literal placeholders.
      if (!Object.hasOwn(variables, name)) return match;
      const value = variables[name];
      return value === undefined || value === null ? match : value;
    },
  );
}

export interface GeneratedCommitMessage {
  subject: string;
  body: string;
  message: string;
}

export function splitGeneratedCommitMessage(raw: string): GeneratedCommitMessage {
  const normalized = cleanGeneratedText(raw);
  const firstNewline = normalized.indexOf("\n");
  const subjectLine = firstNewline === -1 ? normalized : normalized.slice(0, firstNewline);
  const subject = subjectLine.trim().replace(/[.]+$/g, "").trimEnd();
  const body = firstNewline === -1 ? "" : normalized.slice(firstNewline + 1).trim();
  const safeSubject = subject.length > 0 ? subject : "Update project files";
  return { subject: safeSubject, body, message: body.length > 0 ? `${safeSubject}\n\n${body}` : safeSubject };
}

// DeepSeek-R1/Qwen3/Kimi K2 reasoning uses <think>; Kimi-VL-Thinking uses ◁think▷.
const REASONING_TAGS = [
  { open: "<think>", close: "</think>" },
  { open: "◁think▷", close: "◁/think▷" },
] as const;

function stripLeadingReasoningBlock(text: string): string {
  for (const { open, close } of REASONING_TAGS) {
    if (!text.startsWith(open)) continue;
    const closeIndex = text.indexOf(close, open.length);
    return closeIndex === -1 ? text : text.slice(closeIndex + close.length).trim();
  }
  return text;
}

/** Remove surrounding whitespace, one enclosing fence, CLI progress preambles and leading reasoning from generated answers. */
export function cleanGeneratedText(raw: string): string {
  let text = raw.replace(/\r\n/g, "\n").trim();
  // Discard CLI progress preambles before the actual answer.
  const firstNewline = text.indexOf("\n");
  if (firstNewline !== -1) {
    const firstLine = text.slice(0, firstNewline);
    if (/^(generating|thinking)\b/i.test(firstLine) || /^[.…]+$/.test(firstLine.trim())) {
      text = text.slice(firstNewline + 1).trim();
    }
  }
  text = stripLeadingReasoningBlock(text);
  const fenced = /^```[A-Za-z0-9_-]*\n([\s\S]*)\n```$/u.exec(text);
  if (fenced) text = fenced[1].trim();
  // Some CLIs ignore raw-text instructions and emit list markers; keep those out of Git subjects.
  return text.replace(/^(\s*)(?:[-*•●]\s+|\d+[.)]\s+)/, "$1").trim();
}

export function stripAnsiControlSequences(value: string): string {
  // Raw CLI failures can contain both CSI colors/cursor and OSC titles/hyperlinks.
  return value.replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b\r\n]*(?:\u0007|\u001b\\))/g, "");
}

// Bound scans to the output's ends.
const FAILURE_EXCERPT_SCAN_WINDOW = 8192;
const FAILURE_EXCERPT_HEAD_LINE_COUNT = 2;
const FAILURE_EXCERPT_HEAD_BUDGET = 100;
const FAILURE_EXCERPT_TAIL_BUDGET = 130;
const FAILURE_EXCERPT_SINGLE_BUDGET = 240;

function excerptLines(text: string, fromEnd: boolean, max: number): string[] {
  const lines = text.split(/\r\n|\r|\n/);
  if (fromEnd) lines.reverse();
  const collected: string[] = [];
  for (const raw of lines) {
    if (collected.length >= max) break;
    const line = stripAnsiControlSequences(raw).trim();
    if (line) collected.push(line);
  }
  return fromEnd ? collected.reverse() : collected;
}

function truncateExcerptPart(value: string, budget: number): string {
  return value.length > budget ? `${value.slice(0, budget).trimEnd()}…` : value;
}

/** The first and last lines of a failed CLI's output, stderr first: error formats drift, so nothing is interpreted. */
export function excerptAgentFailureOutput(stdout: string, stderr: string): string | null {
  const source = /\S/.test(stderr) ? stderr : stdout;
  if (!/\S/.test(source)) return null;
  const head = excerptLines(source.slice(0, FAILURE_EXCERPT_SCAN_WINDOW), false, Number.POSITIVE_INFINITY);
  if (source.length <= FAILURE_EXCERPT_SCAN_WINDOW && head.length <= FAILURE_EXCERPT_HEAD_LINE_COUNT + 1) {
    return head.length ? truncateExcerptPart(head.join(" "), FAILURE_EXCERPT_SINGLE_BUDGET) : null;
  }
  const headLines = head.slice(0, FAILURE_EXCERPT_HEAD_LINE_COUNT);
  const tailLine = excerptLines(source.slice(-FAILURE_EXCERPT_SCAN_WINDOW), true, 1)[0] ?? null;
  if (!headLines.length) return tailLine ? truncateExcerptPart(tailLine, FAILURE_EXCERPT_SINGLE_BUDGET) : null;
  const headPart = truncateExcerptPart(headLines.join(" "), FAILURE_EXCERPT_HEAD_BUDGET);
  if (tailLine === null || headLines.includes(tailLine)) return headPart;
  return `${headPart} … ${truncateExcerptPart(tailLine, FAILURE_EXCERPT_TAIL_BUDGET)}`;
}

/** One line for an error message: control and bidi characters out, filesystem paths redacted, at most 240 characters. */
export function sanitizeAgentFailureDetail(detail: string | null): string | null {
  const trimmed = detail?.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  // Keep single-segment remedies such as /login while redacting filesystem paths.
  const redacted = trimmed.replace(/(^|[\s"'`(=:,])\/(?:[^\s"'`<>/]+(?:\s+[^\s"'`<>/]+)*(?=\/)\/)+[^\s"'`<>/]+/g, "$1[path]");
  return redacted.length > 240 ? `${redacted.slice(0, 240).trimEnd()}...` : redacted;
}
