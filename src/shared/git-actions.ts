// The Git sidebar's write actions (stage, commit, push, GitHub pull requests) and its AI actions
// (draft a commit message or pull request, send broken checks or review comments to an Agent).
// Everything runs on the repository's host; these are the window's calls and settings. All of the
// channels are desktop only: they change repositories, run Agents and push, so they never enter
// the phone's command registry.

export const gitActionChannels = {
  settingsGet: "git-actions:settings-get",
  settingsSet: "git-actions:settings-set",
  branchState: "git-actions:branch-state",
  stage: "git-actions:stage",
  unstage: "git-actions:unstage",
  commit: "git-actions:commit",
  push: "git-actions:push",
  draftCommitMessage: "git-actions:draft-commit-message",
  pullRequest: "git-actions:pull-request",
  gitlabJobLog: "git-actions:gitlab-job-log",
  draftPullRequest: "git-actions:draft-pull-request",
  createPullRequest: "git-actions:create-pull-request",
  fixChecksPrompt: "git-actions:fix-checks-prompt",
  resolveCommentsPrompt: "git-actions:resolve-comments-prompt",
} as const;

export const gitActionInvokeChannels: readonly string[] = Object.values(gitActionChannels);

/** Which repository on which host: every call names both. */
export interface GitActionTarget {
  hostId: string;
  repositoryPath: string;
}

export interface GitBranchState {
  /** The checked-out branch; absent when HEAD is detached. */
  branch?: string;
  detached: boolean;
  /** The repository has no commit yet. */
  unborn: boolean;
  /** The upstream as Git names it, e.g. origin/feature. */
  upstream?: string;
  ahead: number;
  behind: number;
  remotes: string[];
  /**
   * Where 推送 would go: remote and branch there; absent when there is no remote to push to.
   * `exists` and `ahead` compare HEAD with that remote branch as last fetched or pushed (it can be
   * another remote than the upstream's, with branch.<name>.pushRemote), so 推送 and 创建 PR follow
   * what that remote has, not only the upstream.
   */
  pushTarget?: { remote: string; branch: string; setUpstream: boolean; exists: boolean; ahead: number };
  /** Remote branches to choose a pull request's base from (short names, without the remote). */
  baseCandidates: string[];
  /** The remote's default branch when known (origin/HEAD), else main or master when present. */
  defaultBase?: string;
}

export interface GitStageInput extends GitActionTarget {
  /** Repository-relative paths; leave out (with all) to stage or unstage everything. */
  paths?: string[];
  all?: boolean;
}

export interface GitCommitInput extends GitActionTarget {
  message: string;
}

export interface GitCommitResult {
  hash: string;
  summary: string;
}

export interface GitPushResult {
  remote: string;
  branch: string;
  setUpstream: boolean;
}

export interface GitCommitMessageDraft {
  message: string;
  /** The staged diff was cut to fit the prompt. */
  truncated: boolean;
  agentLabel: string;
}

export interface GitPullRequestDraftInput extends GitActionTarget {
  base: string;
  currentTitle: string;
  currentBody: string;
  currentDraft: boolean;
}

export interface GitPullRequestDraft {
  base: string;
  title: string;
  body: string;
  draft: boolean;
  truncated: boolean;
  agentLabel: string;
}

export interface GitCreatePullRequestInput extends GitActionTarget {
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

export type PullRequestCheckStatus = "queued" | "in_progress" | "completed";
export type PullRequestCheckConclusion =
  | "success" | "failure" | "cancelled" | "timed_out" | "skipped" | "neutral" | "action_required" | "pending" | null;

export interface PullRequestCheck {
  name: string;
  status: PullRequestCheckStatus;
  conclusion: PullRequestCheckConclusion;
  url: string | null;
  workflowName?: string;
  /** GitHub Actions ids from the check's URL; a job's log can be read only with jobId. */
  runId?: number;
  jobId?: number;
}

export interface PullRequestReviewComment {
  author: string;
  body: string;
  url?: string;
  createdAt?: string;
}

/** An unresolved review thread: its place in the diff and its comments, the first one opening it. */
export interface PullRequestReviewThread {
  id: string;
  path?: string;
  line?: number;
  startLine?: number;
  isOutdated: boolean;
  comments: PullRequestReviewComment[];
}

export interface PullRequestInfo {
  number: number;
  title: string;
  url: string;
  state: "open" | "closed" | "merged";
  isDraft: boolean;
  baseRefName: string;
  headRefName: string;
  mergeable?: string;
  mergeStateStatus?: string;
  reviewDecision?: string;
  checks: PullRequestCheck[];
  /** Unresolved review threads; undefined when GitHub could not be asked for them. */
  reviewThreads?: PullRequestReviewThread[];
  /** More threads than Moshi reads (1000): some unresolved ones may be missing. */
  reviewThreadsIncomplete?: boolean;
  reviewThreadsError?: string;
}

export type GitHubPullRequestLookup = { kind: "none"; branch?: string } | { kind: "found"; pullRequest: PullRequestInfo };

export interface GitLabBranchReview {
  kind: "gitlab";
  projectUrl: string;
  branch: string;
  mergeRequest?: { number: number; title: string; url: string; state: string; target: string };
  mergeRequestError?: string;
  pipeline?: {
    id: number;
    projectId: number;
    source?: "branch" | "mergeRequest";
    status: string;
    url: string;
    failedJobs: Array<{ id: number; name: string; stage: string; url: string }>;
    moreJobs?: boolean;
    jobsError?: string;
  };
  pipelineError?: string;
}

export type GitPullRequestLookup = GitHubPullRequestLookup | GitLabBranchReview;

export interface GitAgentPrompt {
  prompt: string;
  /** How many checks or threads went in. */
  count: number;
}

export type GitDraftAgent = "claude" | "codex" | "custom";
export type GitTextActionId = "commitMessage" | "pullRequest";
export type GitLaunchActionId = "fixChecks" | "resolveComments";
export type GitEffort = "" | "low" | "medium" | "high";

export interface GitTextActionRecipe {
  agent: GitDraftAgent;
  /** What the Agent is given: `{basePrompt}` is Moshi's own prompt, other `{names}` the action's values. */
  commandInputTemplate: string;
}

export interface GitLaunchActionRecipe {
  /** What is put in the linked session's input: `{basePrompt}` is Moshi's own prompt. */
  commandInputTemplate: string;
}

export interface GitAgentOptions {
  /** Empty: the CLI's own default model. */
  model: string;
  effort: GitEffort;
}

export interface GitActionsSettings {
  /** 显示 AI 操作: the AI buttons in the Git sidebar. */
  enabled: boolean;
  actions: {
    commitMessage: GitTextActionRecipe;
    pullRequest: GitTextActionRecipe;
    fixChecks: GitLaunchActionRecipe;
    resolveComments: GitLaunchActionRecipe;
  };
  /** The command a recipe set to 自定义命令 runs; `{prompt}` passes the prompt as an argument, else stdin. */
  customAgentCommand: string;
  agents: { claude: GitAgentOptions; codex: GitAgentOptions };
  prCreationDefaults: {
    draft: boolean;
    generateDetailsOnOpen: boolean;
    openAfterCreate: boolean;
  };
}

export const DEFAULT_COMMAND_TEMPLATE = "{basePrompt}";

/** The variables each action's template can use, after Orca's source-control-ai-action-variables.ts. */
export const gitActionVariables: Record<GitTextActionId | GitLaunchActionId, readonly string[]> = {
  commitMessage: ["basePrompt", "branch", "stagedFiles", "stagedPatch"],
  pullRequest: ["basePrompt", "branch", "baseBranch", "currentTitle", "currentBody", "commitSummary", "changedFiles", "patch"],
  fixChecks: ["basePrompt"],
  resolveComments: ["basePrompt"],
};

/**
 * Orca's defaults: Claude drafts both texts with `{basePrompt}` as is, Sonnet at low effort, and a
 * pull request starts as ready for review. Codex runs its own configured model (Orca names a
 * model id, which an account or CLI version without it would refuse).
 */
export function defaultGitActionsSettings(): GitActionsSettings {
  return {
    enabled: true,
    actions: {
      commitMessage: { agent: "claude", commandInputTemplate: DEFAULT_COMMAND_TEMPLATE },
      pullRequest: { agent: "claude", commandInputTemplate: DEFAULT_COMMAND_TEMPLATE },
      fixChecks: { commandInputTemplate: DEFAULT_COMMAND_TEMPLATE },
      resolveComments: { commandInputTemplate: DEFAULT_COMMAND_TEMPLATE },
    },
    customAgentCommand: "",
    agents: { claude: { model: "sonnet", effort: "low" }, codex: { model: "", effort: "low" } },
    prCreationDefaults: { draft: false, generateDetailsOnOpen: false, openAfterCreate: false },
  };
}

const TEMPLATE_LIMIT = 20_000;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isAgent = (value: unknown): value is GitDraftAgent => value === "claude" || value === "codex" || value === "custom";
const isEffort = (value: unknown): value is GitEffort => value === "" || value === "low" || value === "medium" || value === "high";
// A model is one argv word: letters, digits and the punctuation model ids use, never read as an option.
const modelPattern = /^(?:[A-Za-z0-9._:/@[\]][A-Za-z0-9._:/@[\]-]{0,119})?$/u;

function template(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length <= TEMPLATE_LIMIT ? value : fallback;
}

/** Saved or sent settings with every missing or invalid field at its default. */
export function normalizeGitActionsSettings(value: unknown): GitActionsSettings {
  const defaults = defaultGitActionsSettings();
  if (!isRecord(value)) return defaults;
  const actions = isRecord(value.actions) ? value.actions : {};
  const text = (id: GitTextActionId): GitTextActionRecipe => {
    const recipe = isRecord(actions[id]) ? actions[id] : {};
    return {
      agent: isAgent(recipe.agent) ? recipe.agent : defaults.actions[id].agent,
      commandInputTemplate: template(recipe.commandInputTemplate, defaults.actions[id].commandInputTemplate),
    };
  };
  const launch = (id: GitLaunchActionId): GitLaunchActionRecipe => {
    const recipe = isRecord(actions[id]) ? actions[id] : {};
    return { commandInputTemplate: template(recipe.commandInputTemplate, defaults.actions[id].commandInputTemplate) };
  };
  const agents = isRecord(value.agents) ? value.agents : {};
  const agent = (id: "claude" | "codex"): GitAgentOptions => {
    const options = isRecord(agents[id]) ? agents[id] : {};
    return {
      model: typeof options.model === "string" && modelPattern.test(options.model.trim()) ? options.model.trim() : defaults.agents[id].model,
      effort: isEffort(options.effort) ? options.effort : defaults.agents[id].effort,
    };
  };
  const pr = isRecord(value.prCreationDefaults) ? value.prCreationDefaults : {};
  const flag = (key: keyof GitActionsSettings["prCreationDefaults"]): boolean =>
    typeof pr[key] === "boolean" ? pr[key] as boolean : defaults.prCreationDefaults[key];
  return {
    enabled: typeof value.enabled === "boolean" ? value.enabled : defaults.enabled,
    actions: {
      commitMessage: text("commitMessage"),
      pullRequest: text("pullRequest"),
      fixChecks: launch("fixChecks"),
      resolveComments: launch("resolveComments"),
    },
    customAgentCommand: typeof value.customAgentCommand === "string" && value.customAgentCommand.length <= 4_000
      ? value.customAgentCommand : defaults.customAgentCommand,
    agents: { claude: agent("claude"), codex: agent("codex") },
    prCreationDefaults: {
      draft: flag("draft"),
      generateDetailsOnOpen: flag("generateDetailsOnOpen"),
      openAfterCreate: flag("openAfterCreate"),
    },
  };
}

/** Names of a GitHub pull request's base and the like: what `git check-ref-format --branch` accepts, minus a leading dash. */
export function isSafeBranchName(value: string): boolean {
  return value.length > 0 && value.length <= 255
    && !value.startsWith("-") && !value.startsWith("/") && !value.endsWith("/") && !value.endsWith(".")
    && !value.endsWith(".lock") && !value.includes("..") && !value.includes("@{") && !value.includes("//")
    && !/[\u0000- \u007f~^:?*[\\]/u.test(value);
}
