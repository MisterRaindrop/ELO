/*
 * Adapted from Orca (https://github.com/stablyai/orca) 0f25432f:
 * src/shared/source-control/ai/generation/pull-request-generation.ts (the pull request prompt and
 * reading the Agent's JSON answer). Moshi creates GitHub pull requests only and links no issues, so
 * the provider and linked-issue parts are fixed to "GitHub, none linked".
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import { limitSection, truncateDiffForPrompt } from "./commit-message-prompt";

export interface PullRequestDraftContext {
  branch: string | null;
  base: string;
  currentTitle: string;
  currentBody: string;
  currentDraft: boolean;
  /** `git log --pretty=format:- %s` over merge-base..HEAD. */
  commitSummary: string;
  /** `git diff --name-status` over the same range. */
  changeSummary: string;
  patch: string;
}

export interface GeneratedPullRequestFields {
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

export function buildPullRequestFieldsPrompt(context: PullRequestDraftContext, diffBudget?: number): string {
  return [
    "You are generating pull request details.",
    "Return ONLY compact JSON with this exact shape:",
    "{\"base\":\"branch-name\",\"title\":\"short title\",\"body\":\"markdown description\",\"draft\":false}",
    "",
    "Rules:",
    "- Use the branch diff and commits below as source of truth.",
    "- Keep the base branch as the current base unless the diff clearly targets a different branch.",
    "- Title: concise, specific, no trailing period.",
    "- Body: start with `## Problem`, then `## Solution`, in simple ELI5 language before details.",
    "- Reuse equivalent existing sections instead of duplicating them.",
    "- No GitHub issue is linked; do not invent one.",
    "- Retain every heading, required section, and checklist from Current description; add Problem and Solution first when absent.",
    "- Include testing notes only when evidence exists.",
    "- Leave genuinely unknown template items as TODO or unchecked instead of deleting them.",
    "- draft: true only when the changes clearly look unfinished, WIP, or unsafe to review.",
    "- Do not include labels, reviewers, code fences, prose, or any keys beyond base/title/body/draft.",
    "",
    `Head branch: ${context.branch ?? "(detached)"}`,
    `Current base: ${context.base}`,
    `Current title: ${context.currentTitle || "(empty)"}`,
    `Current description: ${context.currentBody || "(empty)"}`,
    `Current draft: ${context.currentDraft ? "true" : "false"}`,
    "Linked GitHub issue: (none)",
    "",
    "Commits:",
    limitSection(context.commitSummary || "(none)", 8_000),
    "",
    "Changed files:",
    limitSection(context.changeSummary || "(none)", 8_000),
    "",
    "Patch:",
    "```diff",
    truncateDiffForPrompt(context.patch, diffBudget),
    "```",
    "",
    "Final output requirement:",
    "Return compact JSON only with keys base, title, body, and draft. No prose or code fences.",
  ].join("\n");
}

function stripJsonFence(raw: string): string {
  let text = raw.trim();
  const fenced = /^```(?:json)?\r?\n([\s\S]*?)\r?\n```$/iu.exec(text);
  if (fenced) text = fenced[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start !== -1 && end > start ? text.slice(start, end + 1) : text;
}

/** The Agent's JSON, with the current values for anything it left out; throws when there is no JSON object. */
export function parseGeneratedPullRequestFields(
  raw: string,
  fallback: Pick<PullRequestDraftContext, "base" | "currentTitle" | "currentBody" | "currentDraft">,
): GeneratedPullRequestFields {
  const content = stripJsonFence(raw);
  // A small object is all the answer may be: a deep or huge structure is not a pull request draft.
  if (content.length > 256 * 1024) throw new Error("The pull request details are too large.");
  const parsed = JSON.parse(content) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected a JSON object.");
  const record = parsed as Record<string, unknown>;
  const base = typeof record.base === "string" ? record.base.trim() : fallback.base;
  const title = typeof record.title === "string" && record.title.trim()
    ? record.title.trim().replace(/[.]+$/g, "")
    : fallback.currentTitle.trim();
  const body = typeof record.body === "string" ? record.body.replace(/\s+$/g, "") : fallback.currentBody;
  const draft = typeof record.draft === "boolean" ? record.draft : fallback.currentDraft;
  return { base: base || fallback.base, title: title || "Update project files", body, draft };
}
