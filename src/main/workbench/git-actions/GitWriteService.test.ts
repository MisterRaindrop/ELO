// Real git in throwaway repositories, each with a local bare repository as origin.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { git, LocalHostRunner, makeScratch, repositoryWithRemote, testHost, testShells } from "./git-actions-test-support";
import { GitWriteService, parseBranchState } from "./GitWriteService";
import { HostCommandRunner } from "./host-command";

const scratch = makeScratch("moshi-git-write-");
const runner = new LocalHostRunner(scratch.env);
const service = new GitWriteService(new HostCommandRunner(runner, testShells));
afterAll(() => scratch.cleanup());

const status = (repo: string): string => git(scratch, repo, "status", "--porcelain=v1", "--untracked-files=all");

describe("GitWriteService", () => {
  it("stages and unstages exactly the named files, whatever their names look like, without touching the work tree", async () => {
    const { repo } = repositoryWithRemote(scratch, "staging");
    const names = ["*.ts", "-n", "$(touch pwned).txt", "space name.md", ":(top)x", "中文.txt"];
    for (const name of names) writeFileSync(join(repo, name), `${name}\n`);
    writeFileSync(join(repo, "README.md"), "# project\nchanged\n");
    await service.stage(testHost, repo, ["*.ts", "-n", "$(touch pwned).txt"]);
    expect(existsSync(join(repo, "pwned"))).toBe(false);
    const staged = git(scratch, repo, "diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean);
    // Literal pathspecs: `*.ts` staged that one file, not every .ts file.
    expect(staged.sort()).toEqual(["$(touch pwned).txt", "*.ts", "-n"].sort());

    await service.unstage(testHost, repo, ["-n"]);
    expect(git(scratch, repo, "diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean).sort()).toEqual(["$(touch pwned).txt", "*.ts"].sort());
    expect(readFileSync(join(repo, "-n"), "utf8")).toBe("-n\n");

    await service.stage(testHost, repo, "all");
    expect(status(repo).split("\n").every((line) => /^[AM] /u.test(line))).toBe(true);
    await service.unstage(testHost, repo, "all");
    expect(git(scratch, repo, "diff", "--cached", "--name-only")).toBe("");
    // Every change is still in the work tree.
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# project\nchanged\n");
    expect(names.every((name) => existsSync(join(repo, name)))).toBe(true);
    await expect(service.stage(testHost, repo, ["../outside"])).rejects.toThrow("文件路径无效");
    await expect(service.stage(testHost, repo, ["/etc/passwd"])).rejects.toThrow("文件路径无效");
  });

  it("unstages everything during a merge without dropping the merge or its conflicts", async () => {
    const { repo } = repositoryWithRemote(scratch, "merging");
    git(scratch, repo, "checkout", "-q", "-b", "topic");
    writeFileSync(join(repo, "README.md"), "# topic\n");
    writeFileSync(join(repo, "added.txt"), "from topic\n");
    git(scratch, repo, "add", ".");
    git(scratch, repo, "commit", "-q", "-m", "Topic");
    git(scratch, repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "README.md"), "# main\n");
    git(scratch, repo, "commit", "-q", "-am", "Main");
    expect(() => git(scratch, repo, "merge", "-q", "topic")).toThrow();
    expect(status(repo).split("\n").sort()).toEqual(["A  added.txt", "UU README.md"]);
    await service.unstage(testHost, repo, "all");
    expect(status(repo).split("\n").sort()).toEqual(["?? added.txt", "UU README.md"]);
    expect(existsSync(join(repo, ".git", "MERGE_HEAD"))).toBe(true);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toContain("<<<<<<<");
  });

  it("stages a deletion and unstages on a branch with no commit yet", async () => {
    const { repo } = repositoryWithRemote(scratch, "deletion");
    git(scratch, repo, "rm", "-q", "--cached", "README.md");
    git(scratch, repo, "reset", "-q");
    await service.stage(testHost, repo, ["README.md"]);
    expect(status(repo)).toBe("");
    const fresh = join(scratch.root, "unborn");
    git(scratch, scratch.root, "init", "-q", "-b", "main", fresh);
    writeFileSync(join(fresh, "a.txt"), "a\n");
    await service.stage(testHost, fresh, ["a.txt"]);
    expect(status(fresh)).toBe("A  a.txt");
    await service.unstage(testHost, fresh, ["a.txt"]);
    expect(status(fresh)).toBe("?? a.txt");
    await expect(service.branchState(testHost, fresh)).resolves.toMatchObject({ branch: "main", unborn: true, remotes: [] });
  });

  it("commits only what is staged, with the message exactly as written", async () => {
    const { repo } = repositoryWithRemote(scratch, "commit");
    writeFileSync(join(repo, "staged.txt"), "staged\n");
    writeFileSync(join(repo, "README.md"), "# project\nnot staged\n");
    await expect(service.commit(testHost, repo, "Nothing yet")).rejects.toThrow("没有已暂存的更改");
    await service.stage(testHost, repo, ["staged.txt"]);
    const message = "Add staged file\n\n- keeps $(whoami) and `backticks` and 'quotes'\n# a markdown heading stays";
    const result = await service.commit(testHost, repo, message);
    expect(result.summary).toBe("Add staged file");
    expect(result.hash).toMatch(/^[0-9a-f]{40}$/u);
    expect(git(scratch, repo, "log", "-1", "--format=%B")).toBe(message);
    expect(git(scratch, repo, "show", "--name-only", "--format=", "HEAD")).toBe("staged.txt");
    // The unstaged change is still there, unstaged.
    expect(git(scratch, repo, "diff", "--name-only")).toBe("README.md");
    expect(git(scratch, repo, "diff", "--cached", "--name-only")).toBe("");
    await expect(service.commit(testHost, repo, "   \n")).rejects.toThrow("请先填写提交信息");
    // A commit runs its hooks with the login shell's PATH; reads do not need it.
    const commitCall = runner.calls.find((call) => call.argv.includes("--file=-") && call.stdin?.startsWith("Add staged file"));
    expect(commitCall?.argv.slice(0, 2)).toEqual(["bash", "-c"]);
    expect(commitCall?.stdin).toBe(`${message}\n`);
    expect(runner.calls.find((call) => call.argv.includes("moshi-git-branch-state"))?.argv.slice(0, 2)).toEqual(["sh", "-c"]);
  });

  it("explains a failing commit hook with its own output", async () => {
    const { repo } = repositoryWithRemote(scratch, "hook");
    writeFileSync(join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho 'lint: 2 problems in src/app.ts' >&2\nexit 1\n", { mode: 0o755 });
    writeFileSync(join(repo, "a.txt"), "a\n");
    await service.stage(testHost, repo, ["a.txt"]);
    await expect(service.commit(testHost, repo, "Add a")).rejects.toThrow("提交失败：lint: 2 problems in src/app.ts");
  });

  it("pushes a new branch with an upstream, then to that upstream, and never forces past a rejection", async () => {
    const { repo, remote } = repositoryWithRemote(scratch, "push");
    git(scratch, repo, "checkout", "-q", "-b", "feature/login");
    writeFileSync(join(repo, "login.ts"), "export {};\n");
    git(scratch, repo, "add", "login.ts");
    git(scratch, repo, "commit", "-q", "-m", "Add login");
    const before = await service.branchState(testHost, repo);
    expect(before).toMatchObject({
      branch: "feature/login", detached: false, unborn: false, remotes: ["origin"],
      pushTarget: { remote: "origin", branch: "feature/login", setUpstream: true },
      baseCandidates: ["main"], defaultBase: "main",
    });
    expect(before.upstream).toBeUndefined();
    await expect(service.push(testHost, repo)).resolves.toEqual({ remote: "origin", branch: "feature/login", setUpstream: true });
    expect(git(scratch, repo, "rev-parse", "--abbrev-ref", "@{u}")).toBe("origin/feature/login");
    expect(git(scratch, remote, "rev-parse", "refs/heads/feature/login")).toBe(git(scratch, repo, "rev-parse", "HEAD"));

    writeFileSync(join(repo, "login.ts"), "export const login = 1;\n");
    git(scratch, repo, "commit", "-q", "-am", "Fill login");
    await expect(service.branchState(testHost, repo)).resolves.toMatchObject({ upstream: "origin/feature/login", ahead: 1, behind: 0 });
    await expect(service.push(testHost, repo)).resolves.toMatchObject({ setUpstream: false });

    // Someone else pushes; the local branch diverges.
    const other = join(scratch.root, "push-other");
    git(scratch, scratch.root, "clone", "-q", "-b", "feature/login", remote, other);
    git(scratch, other, "config", "user.email", "o@example.com");
    git(scratch, other, "config", "user.name", "Other");
    writeFileSync(join(other, "other.txt"), "other\n");
    git(scratch, other, "add", "other.txt");
    git(scratch, other, "commit", "-q", "-m", "Other work");
    git(scratch, other, "push", "-q");
    const theirs = git(scratch, remote, "rev-parse", "refs/heads/feature/login");
    git(scratch, repo, "commit", "-q", "--allow-empty", "-m", "Mine");
    await expect(service.push(testHost, repo)).rejects.toThrow("Moshi 不会强制推送");
    expect(git(scratch, remote, "rev-parse", "refs/heads/feature/login")).toBe(theirs);
    const pushes = runner.calls.map((call) => call.argv).filter((argv) => argv.includes("push"));
    expect(pushes.flat().some((part) => part === "--force" || part === "-f" || part.startsWith("+") || part.startsWith("--force"))).toBe(false);
  });

  it("pushes to the branch's pushRemote and compares with it, not with the upstream", async () => {
    const { repo } = repositoryWithRemote(scratch, "triangle");
    const fork = join(scratch.root, "triangle-fork.git");
    git(scratch, scratch.root, "init", "-q", "--bare", "-b", "main", fork);
    git(scratch, repo, "remote", "add", "fork", fork);
    git(scratch, repo, "config", "branch.main.pushRemote", "fork");
    // Up to date with origin/main, but the fork has never seen the branch.
    await expect(service.branchState(testHost, repo)).resolves.toMatchObject({
      upstream: "origin/main", ahead: 0, pushTarget: { remote: "fork", branch: "main", setUpstream: false, exists: false, ahead: 0 },
    });
    await expect(service.push(testHost, repo)).resolves.toEqual({ remote: "fork", branch: "main", setUpstream: false });
    expect(git(scratch, fork, "rev-parse", "refs/heads/main")).toBe(git(scratch, repo, "rev-parse", "HEAD"));
    git(scratch, repo, "commit", "-q", "--allow-empty", "-m", "Local");
    await expect(service.branchState(testHost, repo)).resolves.toMatchObject({ ahead: 1, pushTarget: { remote: "fork", exists: true, ahead: 1 } });
  });

  it("does not push a detached HEAD or a repository without a remote", async () => {
    const { repo } = repositoryWithRemote(scratch, "detached");
    git(scratch, repo, "checkout", "-q", "--detach");
    await expect(service.push(testHost, repo)).rejects.toThrow("分离 HEAD");
    git(scratch, repo, "checkout", "-q", "main");
    git(scratch, repo, "remote", "remove", "origin");
    await expect(service.push(testHost, repo)).rejects.toThrow("没有配置远端");
  });

  it("reads the staged changes and the branch against its base for the AI prompts", async () => {
    const { repo } = repositoryWithRemote(scratch, "context");
    await expect(service.stagedContext(testHost, repo)).resolves.toBeNull();
    git(scratch, repo, "checkout", "-q", "-b", "feature/docs");
    writeFileSync(join(repo, "docs.md"), "docs\n");
    await service.stage(testHost, repo, ["docs.md"]);
    await expect(service.stagedContext(testHost, repo)).resolves.toEqual({
      branch: "feature/docs",
      stagedSummary: "A\tdocs.md",
      stagedPatch: expect.stringContaining("+docs"),
    });
    await service.commit(testHost, repo, "Add docs");
    const context = await service.pullRequestContext(testHost, repo, { base: "main", currentTitle: "", currentBody: "", currentDraft: false });
    expect(context).toMatchObject({ branch: "feature/docs", base: "main", commitSummary: "- Add docs", changeSummary: "A\tdocs.md" });
    expect(context?.patch).toContain("+docs");
    await expect(service.pullRequestContext(testHost, repo, { base: "--upload-pack=x", currentTitle: "", currentBody: "", currentDraft: false })).rejects.toThrow("基础分支名无效");
    await expect(service.pullRequestContext(testHost, repo, { base: "no-such-base", currentTitle: "", currentBody: "", currentDraft: false })).rejects.toThrow("找不到分支和「no-such-base」的共同提交");
  });

  it("reads branch fields that cannot break its format", () => {
    const field = (value: string): string => Buffer.from(value).toString("base64");
    const line = ["feat\tx", "0", "origin/feat", "2\t1", "origin", "", "refs/heads/feat-upstream", "origin\nfork", "origin/develop", "origin/HEAD\norigin/develop\norigin/main\nfork/main"].map(field).join("\t");
    expect(parseBranchState(`noise\nMOSHI_BRANCH\t${line}\t\n`)).toMatchObject({
      branch: "feat\tx", ahead: 2, behind: 1, upstream: "origin/feat", remotes: ["origin", "fork"],
      baseCandidates: ["develop", "main"], defaultBase: "develop",
    });
    // A branch name a shell or git would read as an option is never a push target.
    const unsafe = ["-x", "0", "", "", "", "", "", "origin", "", ""].map(field).join("\t");
    expect(parseBranchState(`MOSHI_BRANCH\t${unsafe}\t`).pushTarget).toBeUndefined();
  });
});
