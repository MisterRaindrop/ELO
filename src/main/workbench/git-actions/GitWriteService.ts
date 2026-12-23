import type { HostRecord } from "../../../shared/contracts";
import { isSafeBranchName, type GitBranchState, type GitCommitResult, type GitPushResult } from "../../../shared/git-actions";
import type { CommitMessageDraftContext } from "../../../shared/orca/source-control/commit-message-prompt";
import type { PullRequestDraftContext } from "../../../shared/orca/source-control/pull-request-generation";
import { isRepositoryRelativeGitPath } from "../git-path";
import { GitActionError, outputExcerpt, succeededOrCut, type HostCommandResult, type HostCommandRunner } from "./host-command";

/**
 * One read of what 推送 and 创建 PR need: branch, upstream and how far apart they are, the remotes,
 * where a push would go, and the remote branches a pull request could target. Each value is
 * base64 so a branch name cannot break the fields.
 */
const BRANCH_STATE_SCRIPT = String.raw`field() { printf '%s\t' "$(printf '%s' "$1" | base64 | tr -d '\r\n')"; }
branch=$(git symbolic-ref --quiet --short HEAD 2>/dev/null) || branch=
if git rev-parse --verify --quiet HEAD >/dev/null 2>&1; then unborn=0; else unborn=1; fi
upstream=$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null) || upstream=
counts=
if [ -n "$upstream" ]; then counts=$(git rev-list --left-right --count 'HEAD...@{u}' 2>/dev/null) || counts=; fi
branchremote=; pushremote=; merge=
if [ -n "$branch" ]; then
  branchremote=$(git config --get "branch.$branch.remote" 2>/dev/null) || branchremote=
  pushremote=$(git config --get "branch.$branch.pushRemote" 2>/dev/null) || pushremote=$(git config --get remote.pushDefault 2>/dev/null) || pushremote=
  merge=$(git config --get "branch.$branch.merge" 2>/dev/null) || merge=
fi
remotes=$(git remote 2>/dev/null)
basehead=
for remote in origin upstream; do
  if [ -z "$basehead" ]; then basehead=$(git symbolic-ref --quiet --short "refs/remotes/$remote/HEAD" 2>/dev/null) || basehead=; fi
done
refs=$(git for-each-ref --count=500 --format='%(refname:short)' refs/remotes 2>/dev/null)
printf 'MOSHI_BRANCH\t'
field "$branch"; field "$unborn"; field "$upstream"; field "$counts"; field "$branchremote"; field "$pushremote"; field "$merge"; field "$remotes"; field "$basehead"; field "$refs"
printf '\n'
`;

/** Above this the staged patch is left out of the AI prompt (its file list still goes in), as Orca does. */
const STAGED_CONTEXT_BYTES = 10 * 1024 * 1024;
const COMMIT_MESSAGE_LIMIT = 64 * 1024;
const PATH_LIMIT = 2_000;

export class GitWriteService {
  constructor(private readonly commands: HostCommandRunner) {}

  async branchState(host: HostRecord, repositoryPath: string): Promise<GitBranchState> {
    const result = await this.git(host, repositoryPath, ["sh", "-c", BRANCH_STATE_SCRIPT, "moshi-git-branch-state"], { timeoutMs: 20_000 });
    if (result.exitCode !== 0) throw new GitActionError(`读取分支状态失败：${outputExcerpt(result)}`);
    const state = parseBranchState(result.stdout);
    const target = state.pushTarget;
    // A push target other than the upstream (a fork as pushRemote, or no upstream yet) is compared on its own.
    if (target && state.upstream !== `${target.remote}/${target.branch}`) {
      const count = await this.git(host, repositoryPath, ["git", "rev-list", "--count", `refs/remotes/${target.remote}/${target.branch}..HEAD`], { timeoutMs: 20_000 });
      const ahead = Number.parseInt(count.stdout.trim(), 10);
      state.pushTarget = { ...target, exists: count.exitCode === 0 && Number.isFinite(ahead), ahead: count.exitCode === 0 && Number.isFinite(ahead) ? ahead : 0 };
    }
    return state;
  }

  /** `git add -A` for the paths (deletions and new files too), or for everything. */
  async stage(host: HostRecord, repositoryPath: string, paths: readonly string[] | "all"): Promise<void> {
    const argv = paths === "all"
      ? ["git", "add", "-A"]
      // Literal pathspecs: a file named `*.ts` or `:(top)` means itself, not a pattern.
      : ["git", "--literal-pathspecs", "add", "-A", "--", ...requiredPaths(repositoryPath, paths)];
    const result = await this.git(host, repositoryPath, argv, { login: true });
    if (result.exitCode !== 0) throw new GitActionError(`暂存失败：${outputExcerpt(result)}`);
  }

  /**
   * Takes paths out of the index. `git reset` with paths only rewrites those index entries from
   * HEAD: the work tree is never touched, so nothing the user wrote can be lost (on an unborn
   * branch Git treats HEAD as empty). "all" is every staged path that is not in conflict, never a
   * reset without paths: that would also drop an unfinished merge's state (MERGE_HEAD) and its
   * conflict entries.
   */
  async unstage(host: HostRecord, repositoryPath: string, paths: readonly string[] | "all"): Promise<void> {
    let targets: string[];
    if (paths === "all") {
      const staged = await this.git(host, repositoryPath,
        ["git", "diff", "--cached", "--name-only", "-z", "--no-renames", "--diff-filter=ACDMRTXB"],
        { outputLimitBytes: 8 * 1024 * 1024 });
      if (staged.exitCode !== 0 || staged.truncated) throw new GitActionError(`取消暂存失败：${outputExcerpt(staged) || "已暂存的文件太多"}`);
      targets = staged.stdout.split("\0").filter(Boolean);
      if (!targets.length) return;
    } else {
      targets = requiredPaths(repositoryPath, paths);
    }
    // In batches, so a long list never meets the host's limit on a command line.
    for (let start = 0; start < targets.length; start += 500) {
      const result = await this.git(host, repositoryPath, ["git", "--literal-pathspecs", "reset", "--quiet", "--", ...targets.slice(start, start + 500)], { login: true });
      if (result.exitCode !== 0) throw new GitActionError(`取消暂存失败：${outputExcerpt(result)}`);
    }
  }

  /** Commits what is staged, nothing else (no -a), with the message from stdin; hooks run as usual. */
  async commit(host: HostRecord, repositoryPath: string, message: string): Promise<GitCommitResult> {
    const text = message.replace(/\r\n/gu, "\n");
    if (!text.trim()) throw new GitActionError("请先填写提交信息。");
    if (text.length > COMMIT_MESSAGE_LIMIT || text.includes("\0")) throw new GitActionError("提交信息太长或含有无效字符。");
    const result = await this.git(host, repositoryPath, ["git", "commit", "--file=-"], {
      stdin: text.endsWith("\n") ? text : `${text}\n`,
      // Hooks (lint, tests) may take a while.
      timeoutMs: 180_000,
      login: true,
    });
    if (result.exitCode !== 0) throw new GitActionError(describeCommitFailure(result));
    const head = await this.git(host, repositoryPath, ["git", "log", "-1", "--format=%H%x1f%s"]);
    const [hash = "", summary = ""] = head.stdout.trim().split("\x1f");
    return { hash, summary };
  }

  /**
   * Pushes the current branch where Git would (its pushRemote, remote.pushDefault or its own
   * remote, else origin or the only remote) to its upstream branch there, setting the upstream when
   * there is none. Never forced: no --force, and the refspec has no `+`.
   */
  async push(host: HostRecord, repositoryPath: string): Promise<GitPushResult> {
    const state = await this.branchState(host, repositoryPath);
    if (state.detached || !state.branch) throw new GitActionError("当前是分离 HEAD，没有可以推送的分支。请先在终端里切换到一个分支。");
    if (state.unborn) throw new GitActionError("这个仓库还没有提交，先提交一次再推送。");
    if (!state.pushTarget) {
      throw new GitActionError(state.remotes.length
        ? "这个仓库有多个远端，Moshi 不知道该推到哪个。请先在终端里为分支设置上游（git push -u <远端> <分支>）。"
        : "这个仓库没有配置远端（remote），无法推送。");
    }
    const { remote, branch, setUpstream } = state.pushTarget;
    const result = await this.git(host, repositoryPath, [
      "env", "GIT_TERMINAL_PROMPT=0",
      "git", "push", ...(setUpstream ? ["--set-upstream"] : []), "--", remote, `HEAD:refs/heads/${branch}`,
    ], { timeoutMs: 180_000, login: true });
    if (result.exitCode !== 0) throw new GitActionError(describePushFailure(result));
    return { remote, branch, setUpstream };
  }

  /** The staged changes as Orca's commit prompt reads them; null when nothing is staged. */
  async stagedContext(host: HostRecord, repositoryPath: string): Promise<CommitMessageDraftContext | null> {
    const [branch, summary] = await Promise.all([
      this.git(host, repositoryPath, ["git", "symbolic-ref", "--quiet", "--short", "HEAD"], { timeoutMs: 20_000 }),
      this.git(host, repositoryPath, ["git", "diff", "--cached", "--name-status"], { timeoutMs: 30_000, outputLimitBytes: 256 * 1024 }),
    ]);
    if (summary.exitCode !== 0) throw new GitActionError(`读取已暂存的更改失败：${outputExcerpt(summary)}`);
    const stagedSummary = summary.stdout.trim();
    if (!stagedSummary) return null;
    const patch = await this.git(host, repositoryPath,
      ["git", "diff", "--cached", "--patch", "--minimal", "--no-color", "--no-ext-diff"],
      { timeoutMs: 60_000, outputLimitBytes: STAGED_CONTEXT_BYTES });
    if (!succeededOrCut(patch)) throw new GitActionError(`读取已暂存的更改失败：${outputExcerpt(patch)}`);
    return {
      branch: branch.exitCode === 0 ? branch.stdout.trim() || null : null,
      stagedSummary,
      // Oversized patches are optional context; the file summary stays.
      stagedPatch: patch.truncated ? "" : patch.stdout,
    };
  }

  /**
   * The branch against its base as Orca's pull request prompt reads it: commits, changed files and
   * the patch over merge-base..HEAD. The base is fetched first (into its remote-tracking ref only,
   * nothing in the work tree changes) so the comparison is against what GitHub has; when the fetch
   * fails the local ref is used. Null when the branch has nothing over the base.
   */
  async pullRequestContext(host: HostRecord, repositoryPath: string, input: Pick<PullRequestDraftContext, "base" | "currentTitle" | "currentBody" | "currentDraft">): Promise<PullRequestDraftContext | null> {
    const base = input.base.trim();
    if (!isSafeBranchName(base)) throw new GitActionError("基础分支名无效。");
    const state = await this.branchState(host, repositoryPath);
    const remote = state.pushTarget?.remote ?? (state.remotes.includes("origin") ? "origin" : state.remotes[0]);
    let comparison = base;
    if (remote) {
      await this.git(host, repositoryPath, [
        "env", "GIT_TERMINAL_PROMPT=0",
        "git", "fetch", "--no-tags", "--quiet", "--", remote, `+refs/heads/${base}:refs/remotes/${remote}/${base}`,
      ], { timeoutMs: 60_000, login: true });
      const tracking = await this.git(host, repositoryPath, ["git", "rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${base}`]);
      if (tracking.exitCode === 0) comparison = `refs/remotes/${remote}/${base}`;
    }
    const mergeBase = await this.git(host, repositoryPath, ["git", "merge-base", comparison, "HEAD"]);
    if (mergeBase.exitCode !== 0 || !mergeBase.stdout.trim()) {
      throw new GitActionError(`找不到分支和「${base}」的共同提交，请确认基础分支。`);
    }
    const range = `${mergeBase.stdout.trim()}..HEAD`;
    const [commits, changes, patch] = await Promise.all([
      this.git(host, repositoryPath, ["git", "log", "--no-show-signature", "--no-color", "--pretty=format:- %s", "--max-count=50", range], { outputLimitBytes: 256 * 1024 }),
      this.git(host, repositoryPath, ["git", "diff", "--name-status", range], { outputLimitBytes: 256 * 1024 }),
      this.git(host, repositoryPath, ["git", "diff", "--patch", "--minimal", "--no-color", "--no-ext-diff", range], { timeoutMs: 60_000, outputLimitBytes: STAGED_CONTEXT_BYTES }),
    ]);
    const commitSummary = succeededOrCut(commits) ? commits.stdout.trim() : "";
    const changeSummary = succeededOrCut(changes) ? changes.stdout.trim() : "";
    const patchText = succeededOrCut(patch) && !patch.truncated ? patch.stdout.trim() : "";
    if (!commitSummary && !changeSummary && !patchText) return null;
    return {
      branch: state.branch ?? null,
      base,
      currentTitle: input.currentTitle,
      currentBody: input.currentBody,
      currentDraft: input.currentDraft,
      commitSummary,
      changeSummary,
      patch: patchText || (patch.truncated ? "(patch omitted — too large to read; infer the change from the commits and changed files above)" : ""),
    };
  }

  /**
   * Reads run in a plain shell, as GitReadService's do. What changes the repository or talks to its
   * remote (login: true) runs through the login shell: hooks (husky, lint-staged), LFS filters and
   * credential helpers need the tools the user's own PATH finds, not only /usr/bin.
   */
  private git(host: HostRecord, repositoryPath: string, argv: readonly string[], options: { stdin?: string; timeoutMs?: number; outputLimitBytes?: number; login?: boolean } = {}): Promise<HostCommandResult> {
    return this.commands.run(host, { cwd: repositoryPath, argv, timeoutMs: options.timeoutMs ?? 60_000, ...options });
  }
}

function requiredPaths(repositoryPath: string, paths: readonly string[]): string[] {
  if (!paths.length) throw new GitActionError("没有选择文件。");
  if (paths.length > PATH_LIMIT) throw new GitActionError("一次选择的文件太多，请用「全部暂存」或分批操作。");
  return paths.map((path) => {
    if (typeof path !== "string" || !path || path.length > 4_096 || /[\0\r\n]/u.test(path)
      || !isRepositoryRelativeGitPath(repositoryPath, path)) {
      throw new GitActionError("文件路径无效。");
    }
    return path;
  });
}

export function parseBranchState(stdout: string): GitBranchState {
  const line = stdout.split("\n").reverse().find((candidate) => candidate.startsWith("MOSHI_BRANCH\t"));
  if (!line) throw new GitActionError("读取分支状态失败。");
  const fields = line.slice("MOSHI_BRANCH\t".length).split("\t").map((value) => Buffer.from(value, "base64").toString("utf8"));
  const [branch = "", unborn = "", upstream = "", counts = "", branchRemote = "", pushRemote = "", merge = "", remotesText = "", baseHead = "", refsText = ""] = fields;
  const [ahead = 0, behind = 0] = counts.trim().split(/\s+/u).map((value) => Number.parseInt(value, 10) || 0);
  const remotes = remotesText.split("\n").map((value) => value.trim()).filter(Boolean);
  const pushTarget = resolvePushTarget({ branch, upstream, branchRemote, pushRemote, merge, remotes, ahead });
  const baseRemote = pushTarget?.remote ?? (remotes.includes("origin") ? "origin" : remotes[0]);
  const refs = refsText.split("\n").map((value) => value.trim()).filter(Boolean);
  const baseCandidates = baseRemote
    ? [...new Set(refs.filter((ref) => ref.startsWith(`${baseRemote}/`)).map((ref) => ref.slice(baseRemote.length + 1)))]
      .filter((name) => name !== "HEAD" && isSafeBranchName(name))
    : [];
  const headName = baseHead.includes("/") ? baseHead.slice(baseHead.indexOf("/") + 1) : "";
  const defaultBase = headName && isSafeBranchName(headName) ? headName
    : baseCandidates.includes("main") ? "main" : baseCandidates.includes("master") ? "master" : undefined;
  return {
    ...(branch ? { branch } : {}),
    detached: !branch,
    unborn: unborn === "1",
    ...(upstream ? { upstream } : {}),
    ahead,
    behind,
    remotes,
    ...(pushTarget ? { pushTarget } : {}),
    baseCandidates,
    ...(defaultBase ? { defaultBase } : {}),
  };
}

const remoteNamePattern = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/u;

function resolvePushTarget(input: { branch: string; upstream: string; branchRemote: string; pushRemote: string; merge: string; remotes: string[]; ahead: number }): GitBranchState["pushTarget"] {
  if (!input.branch) return undefined;
  // A URL-valued remote setting names no remote Moshi can push to by name.
  const configured = [input.pushRemote, input.branchRemote].find((remote) => remote && input.remotes.includes(remote));
  const remote = configured ?? (input.remotes.includes("origin") ? "origin" : input.remotes.length === 1 ? input.remotes[0] : undefined);
  if (!remote || !remoteNamePattern.test(remote)) return undefined;
  const merged = input.merge.startsWith("refs/heads/") ? input.merge.slice("refs/heads/".length) : "";
  // The upstream branch keeps its own name when the push goes to the upstream's remote.
  const branch = remote === input.branchRemote && merged ? merged : input.branch;
  if (!isSafeBranchName(branch)) return undefined;
  // Pushing to the upstream itself: its counts are the push target's (branchState compares any other target).
  const same = input.upstream === `${remote}/${branch}`;
  return { remote, branch, setUpstream: !input.upstream, exists: same, ahead: same ? input.ahead : 0 };
}

function describeCommitFailure(result: HostCommandResult): string {
  const output = `${result.stdout}\n${result.stderr}`;
  if (/nothing (?:added )?to commit|no changes added to commit|nothing to commit/iu.test(output)) {
    return "没有已暂存的更改。先暂存要提交的文件，再提交。";
  }
  if (/Please tell me who you are|empty ident|user\.email/iu.test(output)) {
    return "主机上的 Git 还没有设置作者信息。请在这台主机的终端里设置 git config user.name 和 user.email。";
  }
  if (/gpg failed|failed to sign|error: gpg|signing failed/iu.test(output)) {
    return `提交签名失败（GPG/SSH 签名需要在终端里输入口令或解锁）：${outputExcerpt(result)}`;
  }
  if (/unmerged files|fix conflicts|you have unmerged paths/iu.test(output)) {
    return "还有没解决的冲突，先解决冲突并暂存后再提交。";
  }
  if (/index\.lock/iu.test(output)) {
    return "仓库正被另一个 Git 命令占用（index.lock），稍后再试。";
  }
  return `提交失败：${outputExcerpt(result)}`;
}

function describePushFailure(result: HostCommandResult): string {
  const output = result.stderr || result.stdout;
  if (/\[rejected\]|non-fast-forward|fetch first|Updates were rejected/iu.test(output)) {
    return "远端有本地没有的提交，推送被拒绝。请先在终端里拉取（git pull）并处理好再推送；Moshi 不会强制推送。";
  }
  if (/pre-push hook|hook declined|\[remote rejected\]/iu.test(output)) {
    return `推送被钩子或远端拒绝：${outputExcerpt(result)}`;
  }
  if (/Permission denied|Authentication failed|could not read Username|terminal prompts disabled|access denied|403/iu.test(output)) {
    return "推送需要登录远端，但主机上没有可用的凭据。请在这台主机的终端里先手动推送一次（配置 SSH 密钥或凭据助手）。";
  }
  if (/Could not resolve host|unable to access|Connection (?:refused|timed out)/iu.test(output)) {
    return `主机连不上远端仓库：${outputExcerpt(result)}`;
  }
  return `推送失败：${outputExcerpt(result)}`;
}
