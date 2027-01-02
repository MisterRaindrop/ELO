import { posix, win32 } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import { isSafeBranchName } from "../../shared/git-actions";
import type { RemoteCommandRunner } from "../remote";
import { hostRoutedRunner, LocalCommandRunner } from "../remote/local-runner";
import { describeGhFailure, parsePullRequestUrl } from "../workbench/git-actions/GitHubCliService";
import { GitWriteService } from "../workbench/git-actions/GitWriteService";
import { HostCommandRunner, outputExcerpt, redactSecrets, type HostCommandOptions } from "../workbench/git-actions/host-command";
import { discardWorktree } from "../worktrees/worktree-guard";

const remoteName = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/u;
const headPrefix = "refs/heads/";
const remotePrefix = "refs/remotes/";
const ghEnv = ["env", "GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "NO_COLOR=1", "gh"];
const prFields = "number,title,state,isDraft,url,headRefName,baseRefName,author,updatedAt,additions,deletions";
const prStates = ["open", "closed", "merged", "all"];
const mergeMethods = ["merge", "squash", "rebase"];
const issueStates = ["open", "closed", "all"];
const issueFields = "number,title,body,state,url,author,labels,updatedAt";
const macHost: HostRecord = {
  id: "mobile-mac", displayName: "This Mac", address: "127.0.0.1", sshPort: 22,
  username: "", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
};

// Resolve the longest existing prefix on the selected host. Pass back the physical
// path so Git never has to follow any symlink from the requested spelling.
const resolveTarget = String.raw`
path=$1
suffix=
while [ ! -d "$path" ]; do
  [ ! -e "$path" ] && [ ! -L "$path" ] && [ "$path" != / ] || exit 1
  suffix=/${"$"}{path##*/}$suffix
  path=${"$"}{path%/*}
  [ -n "$path" ] || path=/
done
cd -P -- "$path" || exit 1
if [ -n "$suffix" ]; then printf '%s%s\n' "${"$"}{PWD%/}" "$suffix"
else printf '%s\n' "$PWD"
fi
`;

interface MobileGitBranch {
  name: string;
  isRemote: boolean;
  isCurrent: boolean;
}

interface MobilePullRequest {
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  url: string;
  headRefName: string;
  baseRefName: string;
  author: { login: string; name?: string; id?: string; is_bot?: boolean } | null;
  updatedAt: string;
  additions: number;
  deletions: number;
}

interface MobileGitWorktree {
  path: string;
  branch: string | null;
  head: string;
  isBare: boolean;
  isMain: boolean;
}

interface MobileGitIssue {
  number: number;
  title: string;
  body: string;
  state: string;
  url: string;
  author: string;
  labels: string[];
  updatedAt: string;
}

interface MobilePullRequestComment {
  id: string;
  author: string;
  body: string;
  path?: string;
  line?: number;
  createdAt: string;
  kind: "comment" | "review";
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > max || value.includes("\0")) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function flag(value: unknown, label: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new Error(`Invalid ${label}`);
  return value;
}

function request(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Git request");
  return value as Record<string, unknown>;
}

function pathsOf(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 2_000) throw new Error("Invalid Git paths");
  const paths = value.map((entry) => {
    const path = text(entry, "Git file path", 4_096);
    const parts = path.split("/");
    if (path.startsWith("/") || parts.includes("..") || !parts.some((part) => part && part !== ".")) {
      throw new Error("Git file paths must stay inside the repository. Use stageAll to stage everything.");
    }
    return path;
  });
  if (paths.reduce((size, path) => size + Buffer.byteLength(path) + 1, 0) > 512 * 1024) throw new Error("Too many Git path bytes");
  return paths;
}

function filePathOf(value: unknown): string {
  const path = text(value, "Git file path", 4_096);
  const normalized = posix.normalize(path);
  if (posix.isAbsolute(path) || win32.isAbsolute(path) || path.split(/[\\/]/u).includes("..") || normalized === "." || path.endsWith("/")) {
    throw new Error("Git file path must be relative and stay inside the repository.");
  }
  return normalized;
}

function positiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid ${label}`);
  return value;
}

function absolutePath(value: unknown, label: string): string {
  const path = text(value, label, 4_096);
  if (!posix.isAbsolute(path) || /[\r\n]/u.test(path) || path.split(/[\\/]/u).includes("..")) {
    throw new Error(`Invalid ${label}. Use an absolute path without directory traversal.`);
  }
  return posix.normalize(path).replace(/\/$/u, "") || "/";
}

function within(directory: string, path: string): boolean {
  const relative = posix.relative(directory, path);
  return relative !== ".." && !relative.startsWith("../") && !posix.isAbsolute(relative);
}

function ghRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function ghText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function ghJson(stdout: string, label: string): unknown {
  try { return JSON.parse(stdout); }
  catch { throw new Error(`GitHub CLI returned invalid ${label}.`); }
}

export class MobileGitActions {
  private readonly commands: HostCommandRunner;
  private readonly git: GitWriteService;
  private readonly pending = new Map<string, Promise<void>>();

  constructor(runner: RemoteCommandRunner | undefined, private readonly findHost: (id: string) => HostRecord | undefined) {
    const local = new LocalCommandRunner();
    this.commands = new HostCommandRunner(runner ? hostRoutedRunner(runner, local, (host) => host === macHost) : local);
    this.git = new GitWriteService(this.commands);
  }

  async commit(value: unknown): Promise<{ ok: true; hash: string; summary: string; branch: string }> {
    const input = request(value), message = text(input.message, "Git commit message", 16 * 1024);
    const paths = pathsOf(input.paths), all = flag(input.stageAll, "stageAll");
    if (all && paths.length) throw new Error("Choose Git paths or stageAll");
    return this.repository(input, async (host, cwd) => {
      const branch = await this.currentBranch(host, cwd);
      if (all) await this.run(host, cwd, ["git", "add", "-A"], "Git staging");
      else if (paths.length) {
        await this.run(host, cwd, ["git", "--literal-pathspecs", "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
          "Git staging", { stdin: paths.join("\0") + "\0" });
      }
      await this.run(host, cwd, ["git", "commit", "-m", message], "Git commit");
      const { stdout } = await this.run(host, cwd, ["git", "log", "-1", "--no-show-signature", "--format=%H%x00%s", `refs/heads/${branch}`], "Reading the new Git commit");
      const [hash = "", summary = ""] = stdout.trimEnd().split("\0");
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(hash)) throw new Error("Git committed but did not return the new commit hash. Refresh Git status.");
      return { ok: true, hash, summary, branch };
    });
  }

  async push(value: unknown): Promise<{ ok: true; branch: string; output: string }> {
    const input = request(value), setUpstream = flag(input.setUpstream, "setUpstream");
    const explicitRemote = input.remote === undefined ? undefined : text(input.remote, "Git remote name", 100);
    if (explicitRemote && !remoteName.test(explicitRemote)) throw new Error("Invalid Git remote name");
    return this.repository(input, async (host, cwd) => {
      const branch = await this.currentBranch(host, cwd, "pushing");
      const state = await this.git.branchState(host, cwd);
      if (state.unborn) throw new Error("Create a commit before pushing.");
      const remote = explicitRemote ?? state.pushTarget?.remote;
      if (!remote || !state.remotes.includes(remote)) throw new Error("Choose a configured Git remote before pushing.");
      const ref = `refs/heads/${branch}`;
      const result = await this.run(host, cwd, ["env", "GIT_TERMINAL_PROMPT=0",
        "git", "-c", "push.followTags=false", "push", ...(setUpstream ? ["--set-upstream"] : []), "--", remote, `${ref}:${ref}`,
      ], "Git push");
      return { ok: true, branch, output: redactSecrets([result.stdout, result.stderr].filter(Boolean).join("\n").trim()) };
    });
  }

  async createPr(value: unknown): Promise<{ ok: true; url: string; title: string }> {
    const input = request(value), title = text(input.title, "PR title", 1_024).trim();
    if (/[\r\n]/u.test(title) || [...title].length > 256) throw new Error("Invalid PR title");
    const body = input.body === undefined ? "" : input.body;
    if (typeof body !== "string" || body.length > 65_536 || body.includes("\0")) throw new Error("Invalid PR body");
    const base = input.base === undefined ? undefined : text(input.base, "PR base branch", 1_024);
    if (base && !isSafeBranchName(base)) throw new Error("Invalid PR base branch");
    const draft = flag(input.draft, "draft");
    return this.repository(input, async (host, cwd) => {
      const branch = await this.currentBranch(host, cwd, "creating a PR");
      if (base) {
        const check = await this.commands.run(host, { cwd, argv: ["git", "check-ref-format", `refs/heads/${base}`] });
        if (check.exitCode !== 0) throw new Error("Invalid PR base branch");
      }
      // An explicit head prevents gh from pushing or forking. A bare branch works for organization repositories.
      const result = await this.commands.run(host, { cwd, login: true, stdin: body, timeoutMs: 90_000, tail: true, argv: [
        ...ghEnv, "pr", "create",
        `--head=${branch}`, `--title=${title}`, "--body-file", "-", ...(base ? [`--base=${base}`] : []), ...(draft ? ["--draft"] : []),
      ] });
      if (result.exitCode === 4) throw new Error("Run gh auth login on the selected host before creating a PR.");
      if (result.exitCode !== 0 && /head sha can't be blank|must first push|head ref must be a branch/iu.test(result.stderr)) {
        throw new Error("Push the current branch to the GitHub repository selected by gh, then create the PR.");
      }
      if (result.exitCode !== 0) throw new Error(describeGhFailure(result, "创建 PR"));
      const url = result.stdout.split(/\r?\n/u).map((line) => line.trim()).find((line) => parsePullRequestUrl(line));
      if (!url) throw new Error("GitHub CLI did not return a PR URL. Check the branch on GitHub before trying again.");
      return { ok: true, url, title };
    });
  }

  async branches(value: unknown): Promise<{ current: string; branches: MobileGitBranch[] }> {
    return this.repository(request(value), async (host, cwd) => {
      const current = await this.readBranch(host, cwd);
      const { stdout, truncated } = await this.run(host, cwd, [
        "git", "for-each-ref", "--sort=refname", "--format=%(refname)%09%(symref)", "refs/heads", "refs/remotes",
      ], "Reading Git branches", { outputLimitBytes: 1024 * 1024 });
      if (truncated) throw new Error("Git branch list is too large.");
      const branches: MobileGitBranch[] = [];
      for (const line of stdout.split("\n")) {
        const [ref, symref] = line.split("\t");
        const isRemote = ref.startsWith(remotePrefix);
        if (!ref || (isRemote && symref)) continue;
        const name = ref.slice((isRemote ? remotePrefix : headPrefix).length);
        branches.push({ name, isRemote, isCurrent: !isRemote && name === current });
      }
      // The initial branch has a symbolic HEAD before it has a ref in the branch list.
      if (current && !branches.some(({ isCurrent }) => isCurrent)) branches.unshift({ name: current, isRemote: false, isCurrent: true });
      return { current, branches };
    });
  }

  async checkout(value: unknown): Promise<{ ok: true; branch: string }> {
    const input = request(value), branch = text(input.branch, "Git branch", 1_024);
    const create = flag(input.create, "create");
    if (!isSafeBranchName(branch) || /[\u0080-\u009f]/u.test(branch)) throw new Error("Invalid Git branch");
    return this.repository(input, async (host, cwd) => {
      const check = await this.commands.run(host, { cwd, argv: ["git", "check-ref-format", "--branch", branch] });
      if (check.exitCode !== 0) throw new Error("Invalid Git branch");
      let args = create ? ["--create", branch] : ["--", branch];
      if (!create && branch.includes("/")) {
        const local = await this.commands.run(host, { cwd, argv: ["git", "show-ref", "--verify", "--quiet", `${headPrefix}${branch}`] });
        if (local.exitCode === 1) {
          const remote = await this.commands.run(host, { cwd, argv: ["git", "show-ref", "--verify", "--quiet", `${remotePrefix}${branch}`] });
          if (remote.exitCode === 0) args = ["--track", "--", `${remotePrefix}${branch}`];
        }
      }
      await this.run(host, cwd, ["git", "switch", ...args], "Git checkout");
      return { ok: true, branch: await this.currentBranch(host, cwd, "checking out") };
    });
  }

  async stage(value: unknown): Promise<{ ok: true }> {
    const input = request(value), filePath = filePathOf(input.filePath);
    if (typeof input.staged !== "boolean") throw new Error("Invalid staged flag");
    const { staged } = input;
    return this.repository(input, async (host, cwd) => {
      const git = ["git", "--literal-pathspecs"];
      if (staged) {
        await this.run(host, cwd, [...git, "add", "--", filePath], "Git staging");
      } else {
        const head = await this.commands.run(host, { cwd, argv: ["git", "rev-parse", "--verify", "--quiet", "HEAD"] });
        const unstage = head.exitCode === 1 ? ["reset", "HEAD"] : ["restore", "--staged"];
        await this.run(host, cwd, [...git, ...unstage, "--", filePath], "Git unstaging");
      }
      return { ok: true };
    });
  }

  async discard(value: unknown): Promise<{ ok: true }> {
    const input = request(value), filePath = filePathOf(input.filePath);
    const untracked = flag(input.untracked, "untracked");
    return this.repository(input, async (host, cwd) => {
      const git = ["git", "--literal-pathspecs"];
      if (untracked) {
        // With an explicit pathspec, clean can remove a directory even without -d.
        const directory = await this.commands.run(host, { cwd, argv: ["test", "-d", filePath] });
        if (directory.exitCode === 0) {
          const symlink = await this.commands.run(host, { cwd, argv: ["test", "-L", filePath] });
          if (symlink.exitCode !== 0) throw new Error("Select a file to discard.");
        } else if (directory.exitCode !== 1) {
          throw new Error("Could not check the file to discard.");
        }
        await this.run(host, cwd, [...git, "clean", "-f", "--", filePath], "Git discard");
      } else {
        const { stdout } = await this.run(host, cwd, [...git, "ls-files", "--cached", "-z", "--", filePath], "Finding the tracked Git file");
        if (!stdout.split("\0").includes(filePath)) throw new Error("Select a tracked file to discard.");
        await this.run(host, cwd, [...git, "checkout", "--", filePath], "Git discard");
      }
      return { ok: true };
    });
  }

  async prList(value: unknown): Promise<{ prs: MobilePullRequest[] }> {
    const input = request(value), state = input.state === undefined ? "open" : input.state;
    const limit = input.limit === undefined ? 30 : positiveInteger(input.limit, "PR list limit");
    if (typeof state !== "string" || !prStates.includes(state)) throw new Error("Invalid PR state");
    return this.repository(input, async (host, cwd) => {
      const { stdout, truncated } = await this.runGh(host, cwd, ["pr", "list", "--state", state, "--limit", String(limit), "--json", prFields], "列出 PR", { outputLimitBytes: 4 * 1024 * 1024 });
      if (truncated) throw new Error("GitHub CLI returned too many PRs. Try a smaller limit.");
      let prs: unknown;
      try { prs = JSON.parse(stdout); }
      catch { throw new Error("GitHub CLI returned an invalid PR list."); }
      if (!Array.isArray(prs)) throw new Error("GitHub CLI returned an invalid PR list.");
      return { prs };
    });
  }

  async prMerge(value: unknown): Promise<{ ok: true; number: number; output: string }> {
    const input = request(value), number = positiveInteger(input.number, "PR number");
    const method = input.method === undefined ? "merge" : input.method;
    if (typeof method !== "string" || !mergeMethods.includes(method)) throw new Error("Invalid PR merge method");
    const expectedHeadSha = input.expectedHeadSha === undefined ? undefined : text(input.expectedHeadSha, "PR head SHA", 64).trim();
    if (expectedHeadSha !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(expectedHeadSha)) {
      throw new Error("Invalid expected PR head SHA");
    }
    return this.repository(input, async (host, cwd) => {
      const { stdout, stderr } = await this.runGh(host, cwd, [
        "pr", "merge", String(number), `--${method}`,
        ...(expectedHeadSha ? [`--match-head-commit=${expectedHeadSha}`] : []),
      ], "合并 PR", { outputLimitBytes: 64 * 1024, tail: true });
      return { ok: true, number, output: redactSecrets([stdout, stderr].filter(Boolean).join("\n").trim()) };
    });
  }

  async worktrees(value: unknown): Promise<{ worktrees: MobileGitWorktree[] }> {
    const input = request(value);
    const path = absolutePath(input.path, "Git repository path");
    return this.repository({ ...input, path }, async (host, cwd) => ({ worktrees: await this.readWorktrees(host, cwd) }), { localByDefault: true, allowBare: true });
  }

  async worktreeCreate(value: unknown, { reuseExisting = false } = {}): Promise<{ ok: true; path: string; branch: string }> {
    const input = request(value), path = absolutePath(input.repoPath, "Git repository path");
    const branch = text(input.branchName, "worktree branch", 1_024);
    if (!isSafeBranchName(branch) || /[\u0080-\u009f]/u.test(branch)) throw new Error("Invalid worktree branch");
    const baseRef = input.baseRef === undefined ? undefined : text(input.baseRef, "worktree base ref", 1_024);
    if (baseRef && (baseRef.startsWith("-") || baseRef.includes("..") || /[\u0000-\u0020\u007f-\u009f]/u.test(baseRef))) {
      throw new Error("Invalid worktree base ref");
    }
    const target = input.targetPath === undefined ? undefined : absolutePath(input.targetPath, "worktree target path");
    return this.repository({ ...input, path }, async (host, cwd) => {
      const check = await this.commands.run(host, { cwd, argv: ["git", "check-ref-format", "--branch", branch] });
      if (check.exitCode !== 0) throw new Error("Invalid worktree branch");
      const worktrees = await this.readWorktrees(host, cwd);
      const anchor = worktrees.find((tree) => tree.isMain)?.path ?? cwd;
      const parent = posix.dirname(anchor);
      const leaf = `${posix.basename(anchor)}-${branch.replace(/[^\p{L}\p{N}._-]+/gu, "-")}`;
      const targetPath = await this.physicalPath(host, cwd, target ?? posix.join(parent, leaf));
      if (targetPath === parent || !within(parent, targetPath)) {
        throw new Error("The worktree target must be under the repository's parent and outside existing worktrees.");
      }
      if (reuseExisting && !baseRef && worktrees.some((tree) => tree.path === targetPath && tree.branch === branch)) {
        return { ok: true, path: targetPath, branch };
      }
      if (worktrees.some((tree) => within(tree.path, targetPath))) {
        throw new Error("The worktree target must be under the repository's parent and outside existing worktrees.");
      }

      const ref = `${headPrefix}${branch}`;
      const existing = await this.commands.run(host, { cwd, argv: ["git", "show-ref", "--verify", "--quiet", ref] });
      if (existing.exitCode !== 0 && existing.exitCode !== 1) {
        throw new Error(`Could not check the worktree branch. ${outputExcerpt(existing)}`);
      }
      if (worktrees.some((tree) => tree.branch === branch)) throw new Error("The branch is already checked out in a worktree.");

      const resolveCommit = async (start: string): Promise<string> => {
        const result = await this.commands.run(host, { cwd, argv: ["git", "rev-parse", "--verify", "--end-of-options", `${start}^{commit}`] });
        const commit = result.stdout.trim();
        if (result.exitCode !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit)) throw new Error("Invalid worktree base ref");
        return commit;
      };
      const args = ["git", "worktree", "add"];
      if (existing.exitCode === 0) {
        if (baseRef && await resolveCommit(baseRef) !== await resolveCommit(ref)) {
          throw new Error("The existing branch points to a different commit than the requested base.");
        }
        args.push("--no-guess-remote", "--", targetPath, branch);
      } else {
        args.push("-b", branch, "--", targetPath, await resolveCommit(baseRef ?? "HEAD"));
      }
      await this.run(host, cwd, args, "Creating the Git worktree");
      return { ok: true, path: targetPath, branch };
    }, { localByDefault: true, allowBare: true });
  }

  async worktreeRemove(value: unknown): Promise<{ ok: true; removedPath: string }> {
    const input = request(value), path = absolutePath(input.repoPath, "Git repository path");
    const worktreePath = absolutePath(input.worktreePath, "worktree path"), force = flag(input.force, "force");
    const found = await this.repository({ ...input, path }, async (host, cwd) => {
      const worktrees = await this.readWorktrees(host, cwd);
      let entry = worktrees.find((tree) => tree.path === worktreePath);
      if (!entry) {
        const physical = await this.physicalPath(host, cwd, worktreePath);
        entry = worktrees.find((tree) => tree.path === physical);
      }
      if (!entry) throw new Error("The path is not a registered worktree of the selected repository.");
      if (entry.isMain) throw new Error("The main worktree cannot be removed.");
      return { host: host === macHost ? undefined : host, repo: worktrees[0].path, path: entry.path };
    }, { localByDefault: true, allowBare: true });
    // `force` is the client's for uncommitted files only: it confirms nothing else that would go along.
    await discardWorktree(found.host, { repo: found.repo, path: found.path, force });
    return { ok: true, removedPath: found.path };
  }

  async issues(value: unknown): Promise<{ issues: MobileGitIssue[] }> {
    const input = request(value), path = absolutePath(input.path, "Git repository path");
    const state = input.state === undefined ? "open" : input.state;
    const limit = input.limit === undefined ? 30 : positiveInteger(input.limit, "issue list limit");
    if (typeof state !== "string" || !issueStates.includes(state)) throw new Error("Invalid issue state");
    return this.repository({ ...input, path }, async (host, cwd) => {
      const { stdout, truncated } = await this.runGh(host, cwd, ["issue", "list", "--state", state, "--limit", String(limit), "--json", issueFields], "列出 GitHub Issues", { outputLimitBytes: 4 * 1024 * 1024 });
      if (truncated) throw new Error("GitHub CLI returned too many issues. Try a smaller limit.");
      const data = ghJson(stdout, "issue list");
      if (!Array.isArray(data)) throw new Error("GitHub CLI returned an invalid issue list.");
      const issues = data.map((item: unknown): MobileGitIssue => {
        const issue = ghRecord(item);
        if (!issue) throw new Error("GitHub CLI returned an invalid issue.");
        const labels = Array.isArray(issue.labels) ? issue.labels.map((label: unknown) => ghText(ghRecord(label)?.name)).filter(Boolean) : [];
        return {
          number: positiveInteger(issue.number, "GitHub issue number"), title: ghText(issue.title), body: ghText(issue.body),
          state: ghText(issue.state), url: ghText(issue.url), author: ghText(ghRecord(issue.author)?.login),
          labels, updatedAt: ghText(issue.updatedAt),
        };
      });
      return { issues };
    }, { localByDefault: true });
  }

  async prComments(value: unknown): Promise<{ number: number; title: string; url: string; comments: MobilePullRequestComment[] }> {
    const input = request(value), path = absolutePath(input.path, "Git repository path");
    const number = positiveInteger(input.number, "PR number");
    return this.repository({ ...input, path }, async (host, cwd) => {
      const { stdout, truncated } = await this.runGh(host, cwd, ["pr", "view", String(number), "--json", "number,title,url,comments,reviews"], "读取 PR 评论", { outputLimitBytes: 4 * 1024 * 1024 });
      if (truncated) throw new Error("GitHub CLI returned too many PR comments.");
      const pr = ghRecord(ghJson(stdout, "PR comment data"));
      if (!pr || pr.number !== number || !Array.isArray(pr.comments) || !Array.isArray(pr.reviews)) {
        throw new Error("GitHub CLI returned invalid PR comment data.");
      }
      const normalize = (items: unknown[], kind: MobilePullRequestComment["kind"]): MobilePullRequestComment[] => items.flatMap((item) => {
        const entry = ghRecord(item);
        if (!entry || typeof entry.id !== "string" || !entry.id) return [];
        return [{
          id: entry.id, author: ghText(ghRecord(entry.author)?.login), body: ghText(entry.body),
          createdAt: ghText(kind === "review" ? entry.submittedAt ?? entry.createdAt : entry.createdAt), kind,
          ...(typeof entry.path === "string" && entry.path ? { path: entry.path } : {}),
          ...(typeof entry.line === "number" && Number.isSafeInteger(entry.line) && entry.line > 0 ? { line: entry.line } : {}),
        }];
      });
      const comments = [...normalize(pr.comments, "comment"), ...normalize(pr.reviews, "review")];
      comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      return { number, title: ghText(pr.title), url: ghText(pr.url), comments };
    }, { localByDefault: true });
  }

  private async readWorktrees(host: HostRecord, cwd: string): Promise<MobileGitWorktree[]> {
    const { stdout, truncated } = await this.run(host, cwd, ["git", "worktree", "list", "--porcelain", "-z"],
      "Reading Git worktrees", { outputLimitBytes: 1024 * 1024 });
    if (truncated) throw new Error("Git worktree list is too large.");
    return stdout.split("\0\0").filter(Boolean).map((record, index) => {
      const [first, ...fields] = record.split("\0");
      if (!first.startsWith("worktree /")) throw new Error("Git returned an invalid worktree list.");
      const head = fields.find((field) => field.startsWith("HEAD "))?.slice("HEAD ".length) ?? "";
      const branch = fields.find((field) => field.startsWith(`branch ${headPrefix}`))?.slice(`branch ${headPrefix}`.length) ?? null;
      return { path: first.slice("worktree ".length), branch, head, isBare: fields.includes("bare"), isMain: index === 0 };
    });
  }

  private async physicalPath(host: HostRecord, cwd: string, path: string): Promise<string> {
    const { stdout } = await this.run(host, cwd, ["sh", "-c", resolveTarget, "moshi-worktree-path", path], "Resolving the worktree path");
    return absolutePath(stdout.replace(/\n$/u, ""), "worktree path");
  }

  private async repository<T>(input: Record<string, unknown>, operation: (host: HostRecord, cwd: string) => Promise<T>,
    { localByDefault = false, allowBare = false } = {}): Promise<T> {
    const host = localByDefault && input.hostId === undefined ? macHost : this.findHost(text(input.hostId, "host ID", 256));
    if (!host) throw new Error("Git host not found. Refresh the host list.");
    const directory = text(input.path, "Git repository path", 4_096);
    let result = await this.commands.run(host, { cwd: directory, argv: ["git", "rev-parse", "--show-toplevel"], login: true });
    if (result.exitCode !== 0 && allowBare) {
      const bare = await this.commands.run(host, { cwd: directory, argv: ["git", "rev-parse", "--is-bare-repository"], login: true });
      if (bare.exitCode === 0 && bare.stdout.trim() === "true") {
        result = await this.commands.run(host, { cwd: directory, argv: ["git", "rev-parse", "--absolute-git-dir"], login: true });
      }
    }
    if (result.exitCode !== 0) throw new Error(`Finding the Git repository failed. ${outputExcerpt(result) || `Exit code ${result.exitCode}`}`);
    const cwd = result.stdout.replace(/\r?\n$/u, "");
    if (!cwd.startsWith("/") || /[\0\r\n]/u.test(cwd)) throw new Error("Invalid Git repository root");
    // Keep the add/commit pair and subsequent reads together for requests made through this bridge.
    let keyDirectory = cwd;
    if (allowBare) {
      const { stdout } = await this.run(host, cwd, ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], "Finding the worktree repository");
      keyDirectory = absolutePath(stdout.replace(/\n$/u, ""), "worktree repository");
    }
    const key = JSON.stringify([host.id, keyDirectory]);
    const previous = this.pending.get(key) ?? Promise.resolve();
    const task = previous.then(() => operation(host, cwd));
    const done = task.then(() => undefined, () => undefined);
    this.pending.set(key, done);
    try { return await task; }
    finally { if (this.pending.get(key) === done) this.pending.delete(key); }
  }

  private async currentBranch(host: HostRecord, cwd: string, action = "committing"): Promise<string> {
    const branch = await this.readBranch(host, cwd);
    if (!branch) throw new Error(`Switch to a Git branch before ${action}.`);
    return branch;
  }

  private async readBranch(host: HostRecord, cwd: string): Promise<string> {
    const result = await this.commands.run(host, { cwd, argv: ["git", "symbolic-ref", "--quiet", "HEAD"] });
    const ref = result.stdout.replace(/\n$/u, "");
    return result.exitCode === 0 && ref.startsWith(headPrefix) ? ref.slice(headPrefix.length) : "";
  }

  private async runGh(host: HostRecord, cwd: string, args: readonly string[], label: string, options: Pick<HostCommandOptions, "outputLimitBytes" | "tail">) {
    const result = await this.commands.run(host, { cwd, login: true, timeoutMs: 90_000, argv: [...ghEnv, ...args], ...options });
    if (result.exitCode === 4) throw new Error("Run gh auth login on the selected host first.");
    if (result.exitCode !== 0) throw new Error(describeGhFailure(result, label));
    return result;
  }

  private async run(host: HostRecord, cwd: string, argv: readonly string[], label: string, options: Pick<HostCommandOptions, "stdin" | "outputLimitBytes"> = {}) {
    const result = await this.commands.run(host, { cwd, argv, login: true, timeoutMs: 110_000, outputLimitBytes: 64 * 1024, tail: true, ...options });
    if (result.exitCode !== 0) throw new Error(`${label} failed. ${outputExcerpt(result) || `Exit code ${result.exitCode}`}`);
    return result;
  }
}
