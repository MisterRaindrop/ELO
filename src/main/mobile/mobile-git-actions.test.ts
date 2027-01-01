import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { gitDiscards } from "../worktrees/worktree-guard-fixture";
import { serializeRemoteArgv, type RemoteCommandRunner } from "../remote";
import { LocalCommandRunner } from "../remote/local-runner";
import { MobileGitActions } from "./mobile-git-actions";

// Every test in this suite spawns multiple real git subprocesses; give CI runners headroom.
vi.setConfig({ testTimeout: 15_000 });

const execute = promisify(execFile);
const host = { id: "mac", address: "127.0.0.1" } as HostRecord;
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function repository() {
  const root = await mkdtemp(join(tmpdir(), "moshi-mobile-git-"));
  roots.push(root);
  const path = join(root, "repo ' $(verbatim)");
  await mkdir(path);
  const git = async (...args: string[]) => (await execute("git", ["-C", path, ...args])).stdout.trimEnd();
  await git("init", "--quiet", "--initial-branch=main");
  await git("config", "user.email", "mobile@example.test");
  await git("config", "user.name", "Mobile Git");
  await git("config", "commit.gpgSign", "false");
  const input = { hostId: host.id, path };
  const writes = (runner: RemoteCommandRunner = new LocalCommandRunner()) => new MobileGitActions(runner, (id) => id === host.id ? host : undefined);
  return { root, path, git, input, writes };
}

const pullRequest = {
  number: 12, title: "Mobile bridge", state: "OPEN", isDraft: false, url: "https://github.example/owner/repo/pull/12",
  headRefName: "feature/mobile", baseRefName: "main", author: { login: "mobile" }, updatedAt: "2026-12-10T12:00:00Z", additions: 14, deletions: 2,
};
const issue = {
  number: 7, title: "Fix preview", body: "Steps\n\n1. Open preview", state: "OPEN",
  url: "https://github.example/owner/repo/issues/7", author: { login: "mobile", name: "Mobile User" },
  labels: [{ name: "bug", color: "ffffff" }, { name: "preview" }, null], updatedAt: "2026-12-10T11:00:00Z",
};
const pullDiscussion = {
  number: pullRequest.number, title: pullRequest.title, url: pullRequest.url,
  comments: [{ id: "c1", author: { login: "mobile" }, body: "A comment", createdAt: "2026-12-10T12:00:00Z" }, null],
  reviews: [{ id: "r1", author: null, body: "Reviewed", submittedAt: "2026-12-10T11:00:00Z", path: "src/test.ts", line: 5 },
    { id: "r2", body: "", submittedAt: "2026-12-10T13:00:00Z", line: 0 }],
};

async function stubGh(f: Awaited<ReturnType<typeof repository>>) {
  const bin = join(f.root, "bin"), capturedArgs = join(f.root, "args"), capturedBody = join(f.root, "body");
  await mkdir(bin);
  await writeFile(join(bin, "gh"), `#!/bin/sh
printf '%s\\0' "$@" > "$TEST_GH_ARGS"
cat > "$TEST_GH_BODY"
case "$TEST_GH_MODE" in
  missing) exit 127 ;;
  not-github) echo 'none of the git remotes configured for this repository point to a known GitHub host' >&2; exit 1 ;;
  auth) echo 'To get started with GitHub CLI, please run: gh auth login' >&2; exit 1 ;;
  invalid-json) printf '%s' '{'; exit 0 ;;
esac
case "$1 $2" in
  'pr create') printf '%s\\n' 'https://github.example/owner/repo/pull/12' ;;
  'pr list') printf '%s\\n' "$TEST_GH_PRS" ;;
  'pr merge') printf 'Merged PR #%s\\n' "$3"; printf 'ghp_abcdefghijklmnopqrstuvwxyz\\n' >&2 ;;
  'issue list') printf '%s\\n' "$TEST_GH_ISSUES" ;;
  'pr view') printf '%s\\n' "$TEST_GH_DISCUSSION" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  let mode = "ready";
  const runner: RemoteCommandRunner = {
    run: async (target, [file, ...args], options) => {
      expect(target).toBe(host);
      const result = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        // Skip the user's login profile so the fixture's stub is always first on PATH.
        const child = execFile(file, args[0] === "-lc" ? ["-c", ...args.slice(1)] : args, {
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_GH_MODE: mode, TEST_GH_ARGS: capturedArgs,
            TEST_GH_BODY: capturedBody, TEST_GH_PRS: JSON.stringify([pullRequest]),
            TEST_GH_ISSUES: JSON.stringify([issue, { ...issue, number: 8, author: null, labels: [] }]), TEST_GH_DISCUSSION: JSON.stringify(pullDiscussion) },
        }, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
        child.stdin?.end(options?.stdin);
      });
      return { ...result, exitCode: 0 };
    },
  };
  return {
    actions: f.writes(runner),
    args: async () => (await readFile(capturedArgs, "utf8")).split("\0").slice(0, -1),
    body: () => readFile(capturedBody, "utf8"),
    setMode: (value: string) => { mode = value; },
  };
}

describe("mobile Git actions", () => {
  it("stages literal paths and deletions, returns the commit, and can stage all from a subdirectory", async () => {
    const f = await repository(), actions = f.writes();
    const deleted = "removed.txt", selected = ":(top)*.txt", flagLike = "--all";
    await writeFile(join(f.path, deleted), "old");
    await actions.commit({ ...f.input, message: "Initial commit", stageAll: true });
    await rm(join(f.path, deleted));
    await writeFile(join(f.path, selected), "chosen");
    await writeFile(join(f.path, flagLike), "chosen too");
    await writeFile(join(f.path, "other.txt"), "leave it");
    const message = "-option-looking title $(touch PWNED) 'quoted'\n\nbody";
    const result = await actions.commit({ ...f.input, message, paths: [deleted, selected, flagLike] });
    expect(result).toEqual({ ok: true, hash: await f.git("rev-parse", "HEAD"), summary: message.split("\n")[0], branch: "main" });
    expect((await f.git("ls-tree", "--name-only", "HEAD")).split("\n")).toEqual([flagLike, selected]);
    expect(await f.git("status", "--porcelain")).toBe("?? other.txt");
    const subdir = join(f.path, "nested");
    await mkdir(subdir);
    await actions.commit({ ...f.input, path: subdir, message: "Everything", stageAll: true });
    expect(await f.git("status", "--porcelain")).toBe("");
    expect(await f.git("show", "HEAD:other.txt")).toBe("leave it");
  });

  it("commits the current index when no staging was requested and serializes overlapping mobile commits", async () => {
    const f = await repository(), actions = f.writes();
    await writeFile(join(f.path, "index.txt"), "already staged");
    await f.git("add", "--", "index.txt");
    await actions.commit({ ...f.input, message: "Index" });
    await writeFile(join(f.path, "one"), "one");
    await writeFile(join(f.path, "two"), "two");
    const commits = await Promise.all([
      actions.commit({ ...f.input, message: "First", paths: ["one"] }),
      actions.commit({ ...f.input, message: "Second", paths: ["two"] }),
    ]);
    for (const [index, path] of ["one", "two"].entries()) {
      expect(await f.git("diff-tree", "--no-commit-id", "--name-only", "-r", commits[index].hash)).toBe(path);
    }
  });

  it("pushes only the current branch to a configured remote and sets its upstream on request", async () => {
    const f = await repository(), actions = f.writes();
    const bare = join(f.root, "target.git");
    await execute("git", ["init", "--quiet", "--bare", bare]);
    await f.git("remote", "add", "backup", bare);
    await writeFile(join(f.path, "change"), "data");
    const commit = await actions.commit({ ...f.input, message: "Initial", stageAll: true });
    await f.git("tag", "-a", "local-tag", "-m", "local only");
    await f.git("config", "push.followTags", "true");
    expect(await actions.push({ ...f.input, remote: "backup", setUpstream: true })).toMatchObject({ ok: true, branch: "main", output: expect.stringContaining("backup") });
    expect(await f.git("rev-parse", "--abbrev-ref", "@{upstream}")).toBe("backup/main");
    expect(await f.git("ls-remote", "--refs", "backup")).toBe(`${commit.hash}\trefs/heads/main`);
    expect(await actions.push(f.input)).toMatchObject({ ok: true, branch: "main" });
    await f.git("switch", "--detach");
    await expect(actions.push(f.input)).rejects.toThrow(/switch to a Git branch/iu);
  });

  it("validates host, file paths, switches and remotes before side effects", async () => {
    const f = await repository(), actions = f.writes();
    await writeFile(join(f.path, "left.txt"), "untouched");
    await expect(actions.commit({ ...f.input, message: "Bad", paths: ["../outside"] })).rejects.toThrow(/paths must stay inside/iu);
    await expect(actions.commit({ ...f.input, message: "Bad", stageAll: true, paths: ["left.txt"] })).rejects.toThrow(/choose Git paths/iu);
    await expect(actions.commit({ ...f.input, message: "Bad", stageAll: "true" })).rejects.toThrow(/invalid stageAll/iu);
    await expect(actions.commit({ ...f.input, message: "Bad", hostId: "elsewhere" })).rejects.toThrow(/host not found/iu);
    await expect(actions.push({ ...f.input, remote: "--all" })).rejects.toThrow(/invalid Git remote/iu);
    await expect(actions.push({ ...f.input, remote: "ssh://example.test/repo" })).rejects.toThrow(/invalid Git remote/iu);
    await expect(actions.createPr({ ...f.input, title: "PR", base: "--base=other" })).rejects.toThrow(/invalid PR base/iu);
    expect(await f.git("status", "--porcelain")).toBe("?? left.txt");
  });

  it("passes PR text as data, handles optional fields, and reports GitHub CLI setup errors", async () => {
    const f = await repository();
    const gh = await stubGh(f), { actions } = gh;
    await f.git("remote", "add", "origin", "https://github.example/owner/repo.git");
    const title = "--option-looking 'title' $(echo literal)", body = "body\n\n\`code\` with $(literal)";
    expect(await actions.createPr({ ...f.input, title, body, base: "release/1", draft: true }))
      .toEqual({ ok: true, url: "https://github.example/owner/repo/pull/12", title });
    expect(await gh.args()).toEqual([
      "pr", "create", "--head=main", `--title=${title}`, "--body-file", "-", "--base=release/1", "--draft",
    ]);
    expect(await gh.body()).toBe(body);
    await actions.createPr({ ...f.input, title: "Defaults" });
    expect(await gh.args()).toEqual(["pr", "create", "--head=main", "--title=Defaults", "--body-file", "-"]);
    expect(await gh.body()).toBe("");
    gh.setMode("missing");
    await expect(actions.createPr({ ...f.input, title: "Missing" })).rejects.toThrow(/安装 GitHub CLI/u);
    gh.setMode("auth");
    await expect(actions.createPr({ ...f.input, title: "Sign in" })).rejects.toThrow(/gh auth login/u);
  });

  it("lists local and remote branches with unborn and detached HEAD states", async () => {
    const f = await repository(), actions = f.writes();
    const main = { name: "main", isRemote: false, isCurrent: true };
    expect(await actions.branches(f.input)).toEqual({ current: "main", branches: [main] });
    await f.git("commit", "--allow-empty", "-m", "Initial");
    await f.git("branch", "feature/a");
    await f.git("update-ref", "refs/remotes/origin/main", "HEAD");
    await f.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    const branches = [
      { name: "feature/a", isRemote: false, isCurrent: false }, main,
      { name: "origin/main", isRemote: true, isCurrent: false },
    ];
    expect(await actions.branches(f.input)).toEqual({ current: "main", branches });
    await f.git("switch", "--detach");
    expect(await actions.branches(f.input)).toEqual({ current: "", branches: branches.map((branch) => ({ ...branch, isCurrent: false })) });
  });

  it("switches to existing and new branches and can track a remote branch", async () => {
    const f = await repository(), actions = f.writes();
    await f.git("commit", "--allow-empty", "-m", "Initial");
    await f.git("branch", "existing");
    await f.git("remote", "add", "origin", "https://github.example/owner/repo.git");
    await f.git("update-ref", "refs/remotes/origin/tracked", "HEAD");
    expect(await actions.checkout({ ...f.input, branch: "existing" })).toEqual({ ok: true, branch: "existing" });
    expect(await actions.checkout({ ...f.input, branch: "feature/new", create: true })).toEqual({ ok: true, branch: "feature/new" });
    expect(await actions.checkout({ ...f.input, branch: "origin/tracked" })).toEqual({ ok: true, branch: "tracked" });
    expect(await f.git("rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/tracked");
    for (const branch of ["--force", "bad\nbranch", "bad\u0085branch", "feature/../outside", "feature/.hidden"]) {
      await expect(actions.checkout({ ...f.input, branch, create: true })).rejects.toThrow(/invalid Git branch/iu);
    }
    expect(await f.git("branch", "--show-current")).toBe("tracked");
  }, 15_000);

  it("stages and unstages one literal path, including before the first commit", async () => {
    const f = await repository(), actions = f.writes();
    const filePath = ":(top)*.txt";
    await writeFile(join(f.path, filePath), "selected");
    await writeFile(join(f.path, "untouched.txt"), "untouched");
    expect(await actions.stage({ ...f.input, filePath, staged: true })).toEqual({ ok: true });
    expect(await f.git("diff", "--cached", "--name-only")).toBe(filePath);
    expect(await actions.stage({ ...f.input, filePath, staged: false })).toEqual({ ok: true });
    expect(await f.git("diff", "--cached", "--name-only")).toBe("");
    expect(await readFile(join(f.path, filePath), "utf8")).toBe("selected");
    await f.git("commit", "--allow-empty", "-m", "Initial");
    await actions.stage({ ...f.input, filePath, staged: true });
    await actions.stage({ ...f.input, filePath, staged: false });
    expect(await f.git("diff", "--cached", "--name-only")).toBe("");
    expect(await f.git("status", "--porcelain")).toBe(`?? ${filePath}\n?? untouched.txt`);
    await expect(actions.stage({ ...f.input, filePath })).rejects.toThrow(/invalid staged/iu);
    await expect(actions.stage({ ...f.input, filePath: "../outside", staged: true })).rejects.toThrow(/relative/iu);
  });

  it("preserves repository paths and file arguments across SSH serialization", async () => {
    const f = await repository();
    const remote = { ...host, id: "ssh", address: "example.test" };
    const runner: RemoteCommandRunner = {
      run: async (target, argv) => {
        expect(target).toBe(remote);
        return { ...await execute("/bin/sh", ["-c", serializeRemoteArgv(argv)]), exitCode: 0 };
      },
    };
    const actions = new MobileGitActions(runner, (id) => id === remote.id ? remote : undefined);
    const input = { ...f.input, hostId: remote.id, filePath: "--a ' $(literal)*" };
    await writeFile(join(f.path, input.filePath), "contents");
    await actions.stage({ ...input, staged: true });
    expect(await f.git("diff", "--cached", "--name-only")).toBe(input.filePath);
    await actions.stage({ ...input, staged: false });
    await actions.discard({ ...input, untracked: true });
    await expect(readFile(join(f.path, input.filePath))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("restores a tracked file from the index and cleans only the selected untracked file", async () => {
    const f = await repository(), actions = f.writes();
    const tracked = "tracked.txt", untracked = "--untracked*";
    await mkdir(join(f.path, "nested"));
    await writeFile(join(f.path, tracked), "committed");
    await writeFile(join(f.path, "nested", "kept"), "committed");
    await f.git("add", "-A");
    await f.git("commit", "-m", "Initial");
    await writeFile(join(f.path, tracked), "staged");
    await f.git("add", "--", tracked);
    await writeFile(join(f.path, tracked), "unstaged");
    await writeFile(join(f.path, "nested", "kept"), "unchanged by discard");
    await writeFile(join(f.path, untracked), "remove");
    await writeFile(join(f.path, "--untracked-other"), "keep");
    expect(await actions.discard({ ...f.input, filePath: tracked })).toEqual({ ok: true });
    expect(await readFile(join(f.path, tracked), "utf8")).toBe("staged");
    expect(await actions.discard({ ...f.input, filePath: untracked, untracked: true })).toEqual({ ok: true });
    await expect(readFile(join(f.path, untracked))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(f.path, "--untracked-other"), "utf8")).toBe("keep");

    const outside = join(f.root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "kept"), "outside");
    await symlink(outside, join(f.path, "link"));
    await actions.discard({ ...f.input, filePath: "link/kept", untracked: true });
    expect(await readFile(join(outside, "kept"), "utf8")).toBe("outside");
    for (const filePath of ["../outside/kept", "nested/../../outside/kept", "/tmp/kept", "C:\\outside\\kept", "."]) {
      await expect(actions.discard({ ...f.input, filePath, untracked: true })).rejects.toThrow(/relative/iu);
    }
    await expect(actions.discard({ ...f.input, filePath: "nested" })).rejects.toThrow(/select a tracked file/iu);
    await expect(actions.discard({ ...f.input, filePath: "nested", untracked: true })).rejects.toThrow(/select a file/iu);
    expect(await readFile(join(f.path, "nested", "kept"), "utf8")).toBe("unchanged by discard");
  });

  it("lists PRs with the requested GitHub CLI fields and validates arguments and output", async () => {
    const f = await repository(), gh = await stubGh(f);
    const fields = "number,title,state,isDraft,url,headRefName,baseRefName,author,updatedAt,additions,deletions";
    expect(await gh.actions.prList(f.input)).toEqual({ prs: [pullRequest] });
    expect(await gh.args()).toEqual(["pr", "list", "--state", "open", "--limit", "30", "--json", fields]);
    expect(await gh.actions.prList({ ...f.input, state: "merged", limit: 120 })).toEqual({ prs: [pullRequest] });
    expect(await gh.args()).toEqual(["pr", "list", "--state", "merged", "--limit", "120", "--json", fields]);
    await expect(gh.actions.prList({ ...f.input, state: "--all" })).rejects.toThrow(/invalid PR state/iu);
    await expect(gh.actions.prList({ ...f.input, limit: 1.5 })).rejects.toThrow(/invalid PR list limit/iu);
    gh.setMode("invalid-json");
    await expect(gh.actions.prList(f.input)).rejects.toThrow(/invalid PR list/iu);
    gh.setMode("missing");
    await expect(gh.actions.prList(f.input)).rejects.toThrow(/GitHub CLI.*gh auth login/u);
  });

  it("merges a PR with the selected method, validates arguments and redacts the CLI output", async () => {
    const f = await repository(), gh = await stubGh(f);
    expect(await gh.actions.prMerge({ ...f.input, number: 12, method: "squash" })).toEqual({ ok: true, number: 12, output: "Merged PR #12\n\n***" });
    expect(await gh.args()).toEqual(["pr", "merge", "12", "--squash"]);
    await gh.actions.prMerge({ ...f.input, number: 12 });
    expect(await gh.args()).toEqual(["pr", "merge", "12", "--merge"]);
    await gh.actions.prMerge({ ...f.input, number: 12, method: "rebase" });
    expect(await gh.args()).toEqual(["pr", "merge", "12", "--rebase"]);
    const headSha = "a".repeat(40);
    await gh.actions.prMerge({ ...f.input, number: 12, method: "squash", expectedHeadSha: headSha });
    expect(await gh.args()).toEqual(["pr", "merge", "12", "--squash", `--match-head-commit=${headSha}`]);
    await expect(gh.actions.prMerge({ ...f.input, number: 12, expectedHeadSha: "not-a-sha" })).rejects.toThrow(/invalid expected PR head SHA/iu);
    await expect(gh.actions.prMerge({ ...f.input, number: "12" })).rejects.toThrow(/invalid PR number/iu);
    await expect(gh.actions.prMerge({ ...f.input, number: 0 })).rejects.toThrow(/invalid PR number/iu);
    await expect(gh.actions.prMerge({ ...f.input, number: 12, method: "admin" })).rejects.toThrow(/invalid PR merge method/iu);
    gh.setMode("auth");
    await expect(gh.actions.prMerge({ ...f.input, number: 12 })).rejects.toThrow(/gh auth login/u);
  });
});

describe("mobile worktrees and GitHub reads", () => {
  it("lists main, linked, detached, and bare worktrees with literal paths", async () => {
    const f = await repository(), actions = f.writes();
    await f.git("commit", "--allow-empty", "-m", "Initial commit");
    const head = await f.git("rev-parse", "HEAD"), root = await realpath(f.root);
    const detached = join(root, "detached with spaces\nand a newline"), bare = join(root, "bare.git");
    await f.git("worktree", "add", "--detach", detached, "HEAD");
    const created = await actions.worktreeCreate({ repoPath: f.path, branchName: "feature/mobile" });
    expect(created).toEqual({ ok: true, path: join(root, basename(f.path) + "-feature-mobile"), branch: "feature/mobile" });
    const { worktrees: [main, ...linked] } = await actions.worktrees({ path: created.path });
    expect(main).toEqual({ path: await realpath(f.path), branch: "main", head, isBare: false, isMain: true });
    expect(linked).toHaveLength(2);
    expect(linked).toEqual(expect.arrayContaining([
      { path: detached, branch: null, head, isBare: false, isMain: false },
      { path: created.path, branch: "feature/mobile", head, isBare: false, isMain: false },
    ]));
    await execute("git", ["init", "--bare", bare]);
    expect(await actions.worktrees({ path: bare })).toEqual({
      worktrees: [{ path: bare, branch: null, head: "", isBare: true, isMain: true }],
    });
  });

  it("places a new worktree beside the main checkout when called from a nested worktree", async () => {
    const f = await repository(), actions = f.writes();
    await f.git("commit", "--allow-empty", "-m", "Initial commit");
    const nested = join(f.path, ".worktrees", "wt1");
    await f.git("worktree", "add", "-b", "wt1", nested);
    await f.git("-C", nested, "commit", "--allow-empty", "-m", "Nested change");
    const input = { hostId: host.id, repoPath: nested, branchName: "feature/next" };
    await expect(actions.worktreeCreate({ ...input, targetPath: join(f.path, "inside") })).rejects.toThrow(/outside existing worktrees/u);
    const created = await actions.worktreeCreate(input);
    expect(created).toEqual({ ok: true, path: join(await realpath(f.root), basename(f.path) + "-feature-next"), branch: "feature/next" });
    expect(await f.git("-C", created.path, "rev-parse", "HEAD")).toBe(await f.git("rev-parse", "wt1"));
  });

  it("creates from an explicit base and checks out an existing unused branch", async () => {
    const f = await repository(), actions = f.writes();
    await f.git("commit", "--allow-empty", "-m", "First");
    const base = await f.git("rev-parse", "HEAD");
    await f.git("branch", "available");
    await f.git("commit", "--allow-empty", "-m", "Second");
    const targetPath = join(f.root, "new folder", "second checkout");
    const input = { hostId: host.id, repoPath: f.path, targetPath };
    const created = await actions.worktreeCreate({ ...input, branchName: "from-base", baseRef: "HEAD~1" });
    expect(created).toEqual({ ok: true, path: await realpath(targetPath), branch: "from-base" });
    expect((await execute("git", ["-C", created.path, "rev-parse", "HEAD"])).stdout.trim()).toBe(base);
    await expect(actions.worktreeCreate({ ...input, targetPath: undefined, branchName: "available", baseRef: "HEAD" })).rejects.toThrow(/different commit/u);
    const reused = await actions.worktreeCreate({ ...input, targetPath: undefined, branchName: "available" });
    expect((await execute("git", ["-C", reused.path, "rev-parse", "HEAD"])).stdout.trim()).toBe(base);
    await expect(actions.worktreeCreate({ ...input, targetPath: join(f.root, "duplicate"), branchName: "available" })).rejects.toThrow(/already checked out/u);
  });

  it("rejects traversal, option-like refs, and worktree target symlink escapes", async () => {
    const f = await repository(), actions = f.writes();
    await f.git("commit", "--allow-empty", "-m", "Initial");
    const input = { repoPath: f.path, branchName: "new-branch" };
    for (const branchName of ["-b", "refs/../branch", "a/.hidden", "@{-1}", "a\nb"]) {
      await expect(actions.worktreeCreate({ ...input, branchName })).rejects.toThrow(/invalid worktree branch/iu);
    }
    for (const baseRef of ["--help", "HEAD..main", "missing"]) {
      await expect(actions.worktreeCreate({ ...input, baseRef })).rejects.toThrow(/invalid worktree base ref/iu);
    }
    await expect(actions.worktrees({ path: f.path + "/../" })).rejects.toThrow(/directory traversal/u);
    await expect(actions.worktreeCreate({ ...input, targetPath: f.root + "/x/../next" })).rejects.toThrow(/directory traversal/u);
    await expect(actions.worktreeCreate({ ...input, targetPath: "relative" })).rejects.toThrow(/absolute path/u);
    await expect(actions.worktreeCreate({ ...input, targetPath: join(f.path, "nested") })).rejects.toThrow(/outside existing worktrees/u);
    const outside = await mkdtemp(join(tmpdir(), "moshi-mobile-outside-"));
    roots.push(outside);
    const link = join(f.root, "outside-link");
    await symlink(outside, link);
    await expect(actions.worktreeCreate({ ...input, targetPath: join(link, "nested", "checkout") })).rejects.toThrow(/repository's parent/u);
    await expect(actions.worktreeCreate({ ...input, targetPath: outside })).rejects.toThrow(/repository's parent/u);
    expect(await f.git("branch", "--list", "new-branch")).toBe("");
  });

  it("refuses removal of the main checkout and only forces dirty linked removal when requested", async () => {
    const f = await repository(), actions = f.writes();
    await f.git("commit", "--allow-empty", "-m", "Initial");
    const { path } = await actions.worktreeCreate({ repoPath: f.path, branchName: "linked" });
    await writeFile(join(path, "dirty"), "untracked");
    const discards = gitDiscards();
    await expect(actions.worktreeRemove({ repoPath: path, worktreePath: f.path, force: true })).rejects.toThrow(/main worktree/u);
    await expect(actions.worktreeRemove({ repoPath: f.path, worktreePath: f.root + "/nested/../target" })).rejects.toThrow(/directory traversal/u);
    await expect(actions.worktreeRemove({ repoPath: f.path, worktreePath: f.root, force: true })).rejects.toThrow(/registered worktree/u);
    await expect(actions.worktreeRemove({ repoPath: f.path, worktreePath: path, force: "true" })).rejects.toThrow(/invalid force/iu);
    await expect(actions.worktreeRemove({ repoPath: f.path, worktreePath: path })).rejects.toThrow(/use --force/u);
    expect(await readFile(join(path, "dirty"), "utf8")).toBe("untracked");
    expect(await actions.worktreeRemove({ repoPath: path, worktreePath: path, force: true })).toEqual({ ok: true, removedPath: path });
    expect((await actions.worktrees({ path: f.path })).worktrees).toHaveLength(1);
    const clean = await actions.worktreeCreate({ repoPath: f.path, branchName: "clean" });
    expect(await actions.worktreeRemove({ hostId: host.id, repoPath: f.path, worktreePath: clean.path })).toEqual({ ok: true, removedPath: clean.path });
    // No host named: this Mac, which the client knows by no record.
    expect(discards.map(([on, request]) => [on?.id, request.force])).toEqual([[undefined, false], [undefined, true], [host.id, false]]);
  });

  it("lists GitHub issues with validated flags and normalized authors and labels", async () => {
    const f = await repository(), gh = await stubGh(f);
    const fields = "number,title,body,state,url,author,labels,updatedAt";
    const first = { ...issue, author: "mobile", labels: ["bug", "preview"] };
    expect(await gh.actions.issues(f.input)).toEqual({ issues: [first, { ...first, number: 8, author: "", labels: [] }] });
    expect(await gh.args()).toEqual(["issue", "list", "--state", "open", "--limit", "30", "--json", fields]);
    await gh.actions.issues({ ...f.input, state: "all", limit: 80 });
    expect(await gh.args()).toEqual(["issue", "list", "--state", "all", "--limit", "80", "--json", fields]);
    await expect(gh.actions.issues({ ...f.input, state: "--all" })).rejects.toThrow(/invalid issue state/iu);
    await expect(gh.actions.issues({ ...f.input, limit: "7" })).rejects.toThrow(/invalid issue list limit/iu);
    gh.setMode("not-github");
    await expect(gh.actions.issues(f.input)).rejects.toThrow(/GitHub/u);
    gh.setMode("missing");
    await expect(gh.actions.issues(f.input)).rejects.toThrow(/GitHub CLI/u);
  });

  it("combines PR comments and reviews and validates missing gh, bad JSON, and PR numbers", async () => {
    const f = await repository(), gh = await stubGh(f);
    const input = { ...f.input, number: 12 };
    expect(await gh.actions.prComments(input)).toEqual({
      number: 12, title: pullRequest.title, url: pullRequest.url, comments: [
        { id: "r1", author: "", body: "Reviewed", path: "src/test.ts", line: 5, createdAt: "2026-12-10T11:00:00Z", kind: "review" },
        { id: "c1", author: "mobile", body: "A comment", createdAt: "2026-12-10T12:00:00Z", kind: "comment" },
        { id: "r2", author: "", body: "", createdAt: "2026-12-10T13:00:00Z", kind: "review" },
      ],
    });
    expect(await gh.args()).toEqual(["pr", "view", "12", "--json", "number,title,url,comments,reviews"]);
    await expect(gh.actions.prComments({ ...input, number: "--web" })).rejects.toThrow(/invalid PR number/iu);
    await expect(gh.actions.prComments({ ...input, number: 0 })).rejects.toThrow(/invalid PR number/iu);
    gh.setMode("invalid-json");
    await expect(gh.actions.prComments(input)).rejects.toThrow(/invalid PR comment data/iu);
    gh.setMode("missing");
    await expect(gh.actions.prComments(input)).rejects.toThrow(/GitHub CLI/u);
  });
});
