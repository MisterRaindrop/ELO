import type { HostRecord } from "../../../shared/contracts";
import { isAbsoluteGitPath } from "../git-path";
import {
  DEFAULT_COMMAND_TEMPLATE,
  type GitActionsSettings,
  type GitActionTarget,
  type GitAgentPrompt,
  type GitBranchState,
  type GitCommitMessageDraft,
  type GitCommitResult,
  type GitPullRequestDraft,
  type GitPullRequestLookup,
  type GitPushResult,
} from "../../../shared/git-actions";
import { renderCommandTemplate } from "../../../shared/orca/source-control/commit-message-prompt";
import { buildFixBrokenChecksPrompt, isBrokenCheck } from "../../../shared/orca/source-control/pr-checks";
import { buildPRCommentsResolutionPrompt, COMMENT_BODY_LIMIT, PROMPT_THREAD_LIMIT } from "../../../shared/orca/source-control/pr-comments";
import type { RemoteCommandRunner } from "../../remote";
import type { GitLabClient } from "../../connectors/gitlab-client";
import { GitAgentDraftService } from "./GitAgentDraftService";
import { GitHubCliService } from "./GitHubCliService";
import { GitWriteService } from "./GitWriteService";
import { GitActionError, HostCommandRunner, redactSecrets, type HostShells } from "./host-command";

/** What goes into a session's input at most; the paste itself refuses 200,000 characters. */
export const AGENT_PROMPT_LIMIT = 150_000;

export interface GitActionsServiceOptions {
  /** The runner the Git sidebar reads through, so writes reach the host the same way. */
  runner: RemoteCommandRunner;
  host: (hostId: string) => Promise<HostRecord>;
  settings: { get(): Promise<GitActionsSettings>; set(value: unknown): Promise<GitActionsSettings> };
  shells?: HostShells;
  gitlab?: () => Pick<GitLabClient, "projectForRemote" | "branchReview" | "jobLog"> | undefined;
}

/**
 * The Git sidebar's write and AI actions for one repository on one host. Every input comes from
 * the window and is checked here; a second write to the same repository while one runs is refused,
 * so a double click cannot commit or push twice.
 */
export class GitActionsService {
  private readonly commands: HostCommandRunner;
  private readonly git: GitWriteService;
  private readonly github: GitHubCliService;
  private readonly drafts: GitAgentDraftService;
  private readonly busy = new Set<string>();

  constructor(private readonly options: GitActionsServiceOptions) {
    const commands = new HostCommandRunner(options.runner, options.shells);
    this.commands = commands;
    this.git = new GitWriteService(commands);
    this.github = new GitHubCliService(commands);
    this.drafts = new GitAgentDraftService(commands, this.git, () => options.settings.get());
  }

  settings(): Promise<GitActionsSettings> {
    return this.options.settings.get();
  }

  /** Exposes underlying services for sibling main-process modules (e.g., PR Review Guide / Watch). */
  get writeService(): GitWriteService {
    return this.git;
  }

  get draftService(): GitAgentDraftService {
    return this.drafts;
  }

  get githubService(): GitHubCliService {
    return this.github;
  }

  saveSettings(value: unknown): Promise<GitActionsSettings> {
    return this.options.settings.set(value);
  }

  async branchState(value: unknown): Promise<GitBranchState> {
    const { host, repositoryPath } = await this.target(value);
    return this.git.branchState(host, repositoryPath);
  }

  async stage(value: unknown): Promise<void> {
    const { host, repositoryPath, input } = await this.target(value);
    const paths = input.all === true ? "all" as const : stringList(input.paths);
    await this.exclusive(host, repositoryPath, () => this.git.stage(host, repositoryPath, paths));
  }

  async unstage(value: unknown): Promise<void> {
    const { host, repositoryPath, input } = await this.target(value);
    const paths = input.all === true ? "all" as const : stringList(input.paths);
    await this.exclusive(host, repositoryPath, () => this.git.unstage(host, repositoryPath, paths));
  }

  async commit(value: unknown): Promise<GitCommitResult> {
    const { host, repositoryPath, input } = await this.target(value);
    if (typeof input.message !== "string") throw new GitActionError("请先填写提交信息。");
    const message = input.message;
    return this.exclusive(host, repositoryPath, () => this.git.commit(host, repositoryPath, message));
  }

  async push(value: unknown): Promise<GitPushResult> {
    const { host, repositoryPath } = await this.target(value);
    return this.exclusive(host, repositoryPath, () => this.git.push(host, repositoryPath));
  }

  async draftCommitMessage(value: unknown): Promise<GitCommitMessageDraft> {
    const { host, repositoryPath } = await this.target(value);
    return this.drafts.commitMessage(host, repositoryPath);
  }

  async pullRequest(value: unknown): Promise<GitPullRequestLookup> {
    const { host, repositoryPath } = await this.target(value);
    const gitlab = this.options.gitlab?.();
    if (gitlab) {
      const state = await this.git.branchState(host, repositoryPath);
      const target = state.pushTarget;
      if (target && !state.detached) {
        const result = await this.commands.run(host, { cwd: repositoryPath, argv: ["git", "remote", "get-url", "--push", "--", target.remote] });
        const remote = result.stdout.trim();
        const url = result.exitCode === 0 ? remoteWebUrl(remote) : undefined;
        const project = url && gitlab.projectForRemote(url, !/^https?:\/\//iu.test(remote));
        if (project) return gitlab.branchReview(project, target.branch);
      }
    }
    return this.github.pullRequest(host, repositoryPath);
  }

  async gitlabJobLog(value: unknown): Promise<string> {
    const input = (value ?? {}) as Record<string, unknown>;
    const review = await this.pullRequest(value);
    const gitlab = this.options.gitlab?.();
    if (!gitlab || review.kind !== "gitlab" || review.projectUrl !== input.projectUrl || review.branch !== input.branch
      || !review.pipeline || review.pipeline.id !== input.pipelineId || review.pipeline.projectId !== input.projectId) {
      throw new GitActionError("分支或流水线已变化，请刷新后再打开日志。");
    }
    const job = review.pipeline.failedJobs.find((item) => item.id === input.jobId);
    if (!job) throw new GitActionError("这条流水线没有这项失败任务，请刷新后再试。");
    return redactSecrets(await gitlab.jobLog(review.projectUrl, review.pipeline.projectId, job.id));
  }

  async draftPullRequest(value: unknown): Promise<GitPullRequestDraft> {
    const { host, repositoryPath, input } = await this.target(value);
    return this.drafts.pullRequest(host, {
      hostId: host.id,
      repositoryPath,
      base: text(input.base, "基础分支"),
      currentTitle: optionalText(input.currentTitle),
      currentBody: optionalText(input.currentBody),
      currentDraft: input.currentDraft === true,
    });
  }

  async createPullRequest(value: unknown): Promise<{ url: string; number?: number }> {
    const { host, repositoryPath, input } = await this.target(value);
    const request = {
      hostId: host.id,
      repositoryPath,
      base: text(input.base, "基础分支"),
      title: optionalText(input.title),
      body: optionalText(input.body),
      draft: input.draft === true,
    };
    return this.exclusive(host, repositoryPath, async () => {
      const state = await this.git.branchState(host, repositoryPath);
      return this.github.createPullRequest(host, request, state);
    });
  }

  /** 把失败的检查发给 Agent: the broken checks with the tail of their job logs, in Orca's prompt. */
  async fixChecksPrompt(value: unknown): Promise<GitAgentPrompt> {
    const { host, repositoryPath } = await this.target(value);
    const lookup = await this.github.pullRequest(host, repositoryPath, { threads: false });
    if (lookup.kind === "none") throw new GitActionError("这个分支还没有 PR。");
    const pr = lookup.pullRequest;
    const broken = pr.checks.filter(isBrokenCheck);
    if (!broken.length) throw new GitActionError("这个 PR 现在没有失败的检查。");
    const details = await this.github.brokenCheckDetails(host, repositoryPath, pr);
    const settings = await this.options.settings.get();
    const prompt = applyTemplate(settings.actions.fixChecks.commandInputTemplate,
      buildFixBrokenChecksPrompt({ reviewNumber: pr.number, reviewTitle: pr.title, reviewUrl: pr.url, details }));
    if (prompt.length > AGENT_PROMPT_LIMIT) throw new GitActionError("失败检查的日志太长，放不进会话输入框。");
    return { prompt, count: broken.length };
  }

  /** 把评审意见发给 Agent: the unresolved review threads with file:line, in Orca's prompt, made to fit the input. */
  async resolveCommentsPrompt(value: unknown): Promise<GitAgentPrompt> {
    const { host, repositoryPath } = await this.target(value);
    const lookup = await this.github.pullRequest(host, repositoryPath);
    if (lookup.kind === "none") throw new GitActionError("这个分支还没有 PR。");
    const pr = lookup.pullRequest;
    if (pr.reviewThreadsError) throw new GitActionError(pr.reviewThreadsError);
    const threads = pr.reviewThreads ?? [];
    if (!threads.length) throw new GitActionError("这个 PR 没有未解决的评审意见。");
    const settings = await this.options.settings.get();
    const build = (threadLimit: number, bodyLimit: number): string => applyTemplate(settings.actions.resolveComments.commandInputTemplate,
      buildPRCommentsResolutionPrompt({ reviewNumber: pr.number, reviewTitle: pr.title, reviewUrl: pr.url, threads, worktreePath: repositoryPath, threadLimit, bodyLimit }));
    // Fewer threads, then shorter bodies, until it fits: the prompt says how many were left out.
    let threadLimit = Math.min(PROMPT_THREAD_LIMIT, threads.length);
    let bodyLimit = COMMENT_BODY_LIMIT;
    let prompt = build(threadLimit, bodyLimit);
    while (prompt.length > AGENT_PROMPT_LIMIT && (threadLimit > 1 || bodyLimit > 500)) {
      if (threadLimit > 1) threadLimit = Math.max(1, Math.floor(threadLimit * 0.7));
      else bodyLimit = Math.max(500, Math.floor(bodyLimit / 2));
      prompt = build(threadLimit, bodyLimit);
    }
    if (prompt.length > AGENT_PROMPT_LIMIT) throw new GitActionError("评审意见太长，放不进会话输入框。");
    return { prompt, count: Math.min(threadLimit, threads.length) };
  }

  private async target(value: unknown): Promise<{ host: HostRecord; repositoryPath: string; input: Record<string, unknown> }> {
    const input = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> & Partial<GitActionTarget> : {};
    if (typeof input.hostId !== "string" || !input.hostId) throw new GitActionError("没有指定主机。");
    const repositoryPath = input.repositoryPath;
    if (typeof repositoryPath !== "string" || !isAbsoluteGitPath(repositoryPath) || repositoryPath.length > 4_096 || /[\0\r\n]/u.test(repositoryPath)) {
      throw new GitActionError("仓库路径无效。");
    }
    return { host: await this.options.host(input.hostId), repositoryPath, input };
  }

  private async exclusive<T>(host: HostRecord, repositoryPath: string, work: () => Promise<T>): Promise<T> {
    const key = `${host.id}\0${repositoryPath}`;
    if (this.busy.has(key)) throw new GitActionError("这个仓库上一个 Git 操作还没完成，请稍候。");
    this.busy.add(key);
    try {
      return await work();
    } finally {
      this.busy.delete(key);
    }
  }
}

function applyTemplate(template: string, basePrompt: string): string {
  if (!template.trim()) throw new GitActionError("这个 AI 操作的命令模板是空的。请在 设置 › Git 里填写，或恢复为 {basePrompt}。");
  return renderCommandTemplate(template || DEFAULT_COMMAND_TEMPLATE, { basePrompt });
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) throw new GitActionError("文件列表无效。");
  return value as string[];
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new GitActionError(`请填写${label}。`);
  return value;
}

function optionalText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Public web identity of a Git remote. Credentials and SSH transport ports stay on the Git host. */
export function remoteWebUrl(remote: string): string | undefined {
  if (!remote || /[\s\0]/u.test(remote)) return undefined;
  try {
    const scp = !remote.includes("://") && /^(?:[^/@:]+@)?([\w.-]+):(.+)$/u.exec(remote);
    const url = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : remote);
    if (!["http:", "https:", "ssh:"].includes(url.protocol)) return undefined;
    const path = decodeURI(url.pathname).replace(/\/+$/u, "").replace(/\.git$/iu, "");
    if (!/^\/(?:[\w.-]+\/)+[\w.-]+$/u.test(path)) return undefined;
    return (url.protocol === "ssh:" ? `https://${url.hostname}` : url.origin) + path;
  } catch { return undefined; }
}
