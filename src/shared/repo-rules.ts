export type RepoRuleSource = "github" | "gitlab";

export const REPO_RULE_TRIGGERS = [
  "pr_opened",
  "review_requested",
  "head_updated",
  "ci_failed",
  "mention",
] as const;

export type RepoRuleTrigger = (typeof REPO_RULE_TRIGGERS)[number];

export const REPO_RULE_TRIGGER_LABELS: Record<RepoRuleTrigger, string> = {
  pr_opened: "新 PR / MR",
  review_requested: "请求评审",
  head_updated: "新提交 (Head 更新)",
  ci_failed: "CI 检查失败",
  mention: "@Bot 提及",
};

export interface RepoRuleRecord {
  id: string;
  botId: string;
  conversationId: string;
  source: RepoRuleSource;
  /** Hostname, e.g. `github.com` or `gitlab.example.com`. */
  host: string;
  /** Repository slug, e.g. `owner/repo` or `group/subgroup/project`. */
  repo: string;
  triggers: RepoRuleTrigger[];
  /** Optional branch filter (target/base branch); empty watches all branches. */
  targetBranch?: string;
  /** Whether to post the Bot's review summary back as a PR comment / MR note. */
  autoReply: boolean;
  enabled: boolean;
  lastCheckedAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RepoRuleDraft {
  id?: string;
  botId: string;
  conversationId?: string;
  source: RepoRuleSource;
  host?: string;
  repo: string;
  triggers: RepoRuleTrigger[];
  targetBranch?: string;
  autoReply?: boolean;
  enabled: boolean;
}

export interface RepoRuleFailedCheck {
  name: string;
  runId?: string;
  url?: string;
  summary?: string;
  logExcerpt?: string;
}

export interface RepoRuleEvent {
  id: string;
  ruleId: string;
  source: RepoRuleSource;
  host: string;
  repo: string;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  headSha: string;
  trigger: RepoRuleTrigger;
  dedupeKey: string;
  author?: string;
  detail?: string;
  failedChecks?: RepoRuleFailedCheck[];
  detectedAt: string;
}

export function isRepoRuleSource(value: unknown): value is RepoRuleSource {
  return value === "github" || value === "gitlab";
}

export function isRepoRuleTrigger(value: unknown): value is RepoRuleTrigger {
  return typeof value === "string" && (REPO_RULE_TRIGGERS as readonly string[]).includes(value);
}

export function normalizeRepoSlug(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\/[^/]+\//iu, "")
    .replace(/\.git$/iu, "")
    .replace(/^\/+|\/+$/gu, "");
}
