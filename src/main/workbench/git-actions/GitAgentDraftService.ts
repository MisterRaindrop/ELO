// AI 起草 runs an Agent CLI non-interactively on the repository's host, as Orca's source-control
// text generation does (src/main/text-generation in https://github.com/stablyai/orca): the action's
// selected agent with its command template, the prompt on stdin, the answer read from stdout.
// Claude runs with no tools at all, no MCP servers and no hooks (a hook would make the run look like
// an Agent session to Moshi); Codex runs in its read-only sandbox without saving a session.
import type { HostRecord } from "../../../shared/contracts";
import {
  DEFAULT_COMMAND_TEMPLATE,
  isSafeBranchName,
  type GitActionsSettings,
  type GitCommitMessageDraft,
  type GitDraftAgent,
  type GitPullRequestDraft,
  type GitPullRequestDraftInput,
  type GitTextActionId,
} from "../../../shared/git-actions";
import {
  buildCommitMessagePrompt,
  excerptAgentFailureOutput,
  limitSection,
  renderCommandTemplate,
  sanitizeAgentFailureDetail,
  splitGeneratedCommitMessage,
  STAGED_DIFF_BYTE_BUDGET,
  truncateDiffForPrompt,
} from "../../../shared/orca/source-control/commit-message-prompt";
import { customCommandUsesPlaceholder, planCustomCommand } from "../../../shared/orca/source-control/custom-command";
import { buildPullRequestFieldsPrompt, parseGeneratedPullRequestFields } from "../../../shared/orca/source-control/pull-request-generation";
import { GitActionError, redactSecrets, type HostCommandResult, type HostCommandRunner } from "./host-command";
import type { GitWriteService } from "./GitWriteService";

export const AGENT_DRAFT_TIMEOUT_MS = 90_000;
/** A prompt passed as one argument must fit a single argv word (Linux allows 128 KiB). */
const ARGV_PROMPT_BYTES = 100_000;
const ARGV_DIFF_BUDGET = 40_000;
const ENTERPRISE_MCP_REFUSAL = "You cannot use --strict-mcp-config when an enterprise MCP config is present";

const agentLabels: Record<GitDraftAgent, string> = { claude: "Claude Code", codex: "Codex", custom: "自定义命令" };

interface AgentInvocation {
  argv: string[];
  stdin?: string;
  label: string;
  agent: GitDraftAgent;
}

export class GitAgentDraftService {
  constructor(
    private readonly commands: HostCommandRunner,
    private readonly git: GitWriteService,
    private readonly settings: () => Promise<GitActionsSettings>,
  ) {}

  async commitMessage(host: HostRecord, repositoryPath: string): Promise<GitCommitMessageDraft> {
    const settings = await this.settings();
    const recipe = settings.actions.commitMessage;
    const context = await this.git.stagedContext(host, repositoryPath);
    if (!context) throw new GitActionError("没有已暂存的更改。先暂存要提交的文件，再让 AI 起草。");
    const budget = this.diffBudget(settings, "commitMessage");
    const prompt = renderPrompt(recipe.commandInputTemplate, {
      basePrompt: buildCommitMessagePrompt(context, budget),
      branch: context.branch ?? "(detached)",
      stagedFiles: limitSection(context.stagedSummary, 6_000),
      stagedPatch: truncateDiffForPrompt(context.stagedPatch, budget),
    });
    const invocation = invocationFor(recipe.agent, settings, prompt);
    const stdout = await this.runAgent(host, repositoryPath, invocation);
    if (!stdout.trim()) throw new GitActionError(`${invocation.label} 没有返回提交信息，请重试。`);
    return {
      message: splitGeneratedCommitMessage(stdout).message.replace(/\s+$/u, ""),
      truncated: !context.stagedPatch.trim() || context.stagedPatch.length > budget,
      agentLabel: invocation.label,
    };
  }

  async pullRequest(host: HostRecord, input: GitPullRequestDraftInput): Promise<GitPullRequestDraft> {
    const settings = await this.settings();
    const recipe = settings.actions.pullRequest;
    const context = await this.git.pullRequestContext(host, input.repositoryPath, input);
    if (!context) throw new GitActionError(`分支相对「${input.base}」没有新的提交，没有可以起草的内容。`);
    const budget = this.diffBudget(settings, "pullRequest");
    const prompt = renderPrompt(recipe.commandInputTemplate, {
      basePrompt: buildPullRequestFieldsPrompt(context, budget),
      branch: context.branch ?? "(detached)",
      baseBranch: context.base,
      currentTitle: context.currentTitle,
      currentBody: context.currentBody,
      commitSummary: limitSection(context.commitSummary, 8_000),
      changedFiles: limitSection(context.changeSummary, 8_000),
      patch: truncateDiffForPrompt(context.patch, budget),
    });
    const invocation = invocationFor(recipe.agent, settings, prompt);
    const stdout = await this.runAgent(host, input.repositoryPath, invocation);
    if (!stdout.trim()) throw new GitActionError(`${invocation.label} 没有返回 PR 内容，请重试。`);
    let fields;
    try {
      fields = parseGeneratedPullRequestFields(stdout, context);
    } catch {
      throw new GitActionError(`${invocation.label} 返回的 PR 内容无法识别（应为 JSON），请重试。`);
    }
    return {
      // A base the Agent made up that is not a branch name keeps the chosen one.
      base: isSafeBranchName(fields.base) ? fields.base : context.base,
      title: fields.title,
      body: fields.body,
      draft: fields.draft,
      truncated: context.patch.length > budget,
      agentLabel: invocation.label,
    };
  }

  /** Runs an arbitrary non-interactive prompt using the configured agent for `action` on `host`. */
  async runPrompt(
    host: HostRecord,
    repositoryPath: string,
    action: GitTextActionId,
    prompt: string,
  ): Promise<{ stdout: string; agentLabel: string; diffBudget: number }> {
    const settings = await this.settings();
    const recipe = settings.actions[action];
    const invocation = invocationFor(recipe.agent, settings, prompt);
    const stdout = await this.runAgent(host, repositoryPath, invocation);
    return {
      stdout,
      agentLabel: invocation.label,
      diffBudget: this.diffBudget(settings, action),
    };
  }

  /** A prompt that must fit one argument gets a smaller share of the diff. */
  private diffBudget(settings: GitActionsSettings, action: GitTextActionId): number {
    return settings.actions[action].agent === "custom" && customCommandUsesPlaceholder(settings.customAgentCommand)
      ? ARGV_DIFF_BUDGET
      : STAGED_DIFF_BYTE_BUDGET;
  }

  private async runAgent(host: HostRecord, repositoryPath: string, invocation: AgentInvocation): Promise<string> {
    const run = async (argv: string[]): Promise<HostCommandResult> => {
      try {
        return await this.commands.run(host, {
          cwd: repositoryPath,
          argv,
          ...(invocation.stdin === undefined ? {} : { stdin: invocation.stdin }),
          login: true,
          timeoutMs: AGENT_DRAFT_TIMEOUT_MS,
          outputLimitBytes: 256 * 1024,
          errorLimitBytes: 16 * 1024,
        });
      } catch (error) {
        if (error instanceof GitActionError && /秒内没有完成/u.test(error.message)) {
          throw new GitActionError(`${invocation.label} 在 ${AGENT_DRAFT_TIMEOUT_MS / 1000} 秒内没有写完，请稍后再试，或换一个更快的模型。`);
        }
        throw error;
      }
    };
    let result = await run(invocation.argv);
    // As Orca: an enterprise MCP policy refuses --strict-mcp-config; once more without it, MCP tools denied instead.
    if (invocation.agent === "claude" && result.exitCode !== 0 && `${result.stdout}\n${result.stderr}`.includes(ENTERPRISE_MCP_REFUSAL)) {
      result = await run(invocation.argv.flatMap((part) => part === "--strict-mcp-config" ? ["--disallowedTools", "mcp__*"] : [part]));
    }
    if (result.exitCode !== 0) throw new GitActionError(describeAgentFailure(invocation, result));
    return result.stdout;
  }
}

function renderPrompt(template: string, variables: Record<string, string>): string {
  if (!template.trim()) throw new GitActionError("这个 AI 操作的命令模板是空的。请在 设置 › Git 里填写，或恢复为 {basePrompt}。");
  return renderCommandTemplate(template || DEFAULT_COMMAND_TEMPLATE, variables);
}

/** The argv for the action's agent: Claude and Codex read the prompt on stdin; a custom command where it says. */
export function invocationFor(agent: GitDraftAgent, settings: GitActionsSettings, prompt: string): AgentInvocation {
  if (agent === "claude") {
    const { model, effort } = settings.agents.claude;
    return {
      agent,
      label: agentLabels.claude,
      stdin: prompt,
      argv: [
        "claude", "-p", "--output-format", "text",
        ...(model ? ["--model", model] : []),
        // No tools: the prompt carries all the context, and the answer is text only.
        "--tools", "", "--permission-mode", "dontAsk",
        ...(effort ? ["--effort", effort] : []),
        "--strict-mcp-config",
        "--settings", "{\"disableAllHooks\":true}",
        "--no-session-persistence",
      ],
    };
  }
  if (agent === "codex") {
    const { model, effort } = settings.agents.codex;
    return {
      agent,
      label: agentLabels.codex,
      stdin: prompt,
      argv: [
        "codex", "exec", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "--color", "never",
        ...(model ? ["--model", model] : []),
        ...(effort ? ["-c", `model_reasoning_effort=${effort}`] : []),
      ],
    };
  }
  const template = settings.customAgentCommand.trim();
  if (!template) throw new GitActionError("这个 AI 操作选了自定义命令，但还没有填写命令。请在 设置 › Git 里填写。");
  const plan = planCustomCommand(template, prompt);
  if (!plan.ok) {
    throw new GitActionError(plan.error === "unclosed-quote" ? "自定义命令里有没配对的引号。"
      : plan.error === "prompt-to-interpreter"
        ? "自定义命令把 {prompt} 交给了 shell 或脚本解释器，diff 里的内容可能被当成命令执行。去掉 {prompt}，改由标准输入传入。"
        : "自定义命令要以程序名开头。");
  }
  if (plan.stdinPayload === null && new TextEncoder().encode(prompt).byteLength > ARGV_PROMPT_BYTES) {
    throw new GitActionError("提示太长，不能作为命令参数传给自定义命令。去掉命令里的 {prompt}，改由标准输入传入。");
  }
  const env = Object.entries(plan.env).map(([name, value]) => `${name}=${value}`);
  return {
    agent,
    label: plan.binary.split("/").at(-1) || agentLabels.custom,
    ...(plan.stdinPayload === null ? {} : { stdin: plan.stdinPayload }),
    argv: [...(env.length ? ["env", ...env] : []), plan.binary, ...plan.args],
  };
}

const AUTH_PATTERNS: Record<"claude" | "codex", RegExp> = {
  claude: /not logged in|run \/login|invalid api key|authentication_error|oauth token (?:has )?expired|credit balance is too low/iu,
  codex: /not logged in|codex login|401 unauthorized|unauthorized|authentication|refresh token|api key/iu,
};

export function describeAgentFailure(invocation: AgentInvocation, result: HostCommandResult): string {
  const output = `${result.stderr}\n${result.stdout}`;
  const binary = invocation.argv[0] === "env" ? invocation.argv.find((part, index) => index > 0 && !/^[A-Za-z_][A-Za-z0-9_]*=/u.test(part)) : invocation.argv[0];
  if (result.exitCode === 127 || /command not found|: not found|No such file or directory/iu.test(result.stderr) && result.exitCode >= 126) {
    if (invocation.agent === "claude") return "这台主机上找不到 Claude Code（claude 命令）。请先在主机上安装并登录，或在 设置 › Git 里换一个 Agent。";
    if (invocation.agent === "codex") return "这台主机上找不到 Codex（codex 命令）。请先在主机上安装并登录，或在 设置 › Git 里换一个 Agent。";
    return `这台主机上找不到自定义命令「${binary ?? ""}」。`;
  }
  if (invocation.agent !== "custom" && AUTH_PATTERNS[invocation.agent].test(output)) {
    return invocation.agent === "claude"
      ? "主机上的 Claude Code 还没有登录（或登录已过期）。请在这台主机的终端里运行 claude 并登录。"
      : "主机上的 Codex 还没有登录（或登录已过期）。请在这台主机的终端里运行 codex login。";
  }
  if (/unknown option|unknown argument|unexpected argument|unrecognized (?:option|argument)|invalid value for/iu.test(output)) {
    return `主机上的 ${invocation.label} 不认识 Moshi 用的参数，可能版本太旧。请升级后再试${invocation.agent === "custom" ? "，或检查自定义命令" : ""}。`;
  }
  const detail = sanitizeAgentFailureDetail(excerptAgentFailureOutput(result.stdout, result.stderr));
  return `${invocation.label} 运行失败（退出码 ${result.exitCode}）${detail ? `：${redactSecrets(detail)}` : "。"}`;
}
