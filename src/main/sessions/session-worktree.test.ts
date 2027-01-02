// The worktree script runs for real against throwaway repositories: the same argv the ssh runner
// would send, executed here with HOME pointing at a temporary directory.
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it as test } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteCommandOptions, RemoteCommandResult, RemoteCommandRunner } from "../remote";
import { setWorktreeTimingSink, type WorktreeTiming } from "../health/worktree-timing";
import { setCowCopy } from "../worktrees/cow-copy";
import { createSessionWorktree, prepareSessionWorktree, provisionSessionWorktree, resolveMainCheckout } from "./session-worktree";

const host = { id: "host-1" } as HostRecord;

class LocalRunner implements RemoteCommandRunner {
  readonly calls: string[][] = [];
  constructor(private readonly env: NodeJS.ProcessEnv) {}
  run(_host: HostRecord, argv: readonly string[], options: RemoteCommandOptions = {}): Promise<RemoteCommandResult> {
    this.calls.push([...argv]);
    return new Promise((resolve, reject) => {
      const child = execFile(argv[0], argv.slice(1), { env: this.env, encoding: "utf8", timeout: options.timeoutMs ?? 20_000 }, (error, stdout, stderr) => {
        if (error) reject(Object.assign(new Error(`${error.message}\n${stderr}`), { exitCode: error.code }));
        else resolve({ stdout, stderr, exitCode: 0 });
      });
      child.stdin?.on("error", () => undefined);
      if (options.stdin !== undefined) child.stdin?.end(options.stdin);
    });
  }
}

const execute = promisify(execFile);

function checkout(scratch: string) {
  const home = join(scratch, "home");
  const repo = join(scratch, "example-repo");
  const env = { ...process.env, LC_ALL: "C", HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: scratch };
  const git = (...args: string[]): string => execFileSync("git", ["-C", repo, ...args], { env, encoding: "utf8" }).trim();
  const runner = new LocalRunner(env);

  return { scratch, home, repo, env, git, runner };
}

describe.concurrent("createSessionWorktree", () => {
  const template = realpathSync(mkdtempSync(join(tmpdir(), "moshi-session-base-")));
  const it = test.extend<{ checkout: ReturnType<typeof checkout> }>({
    checkout: async ({}, use) => {
      const scratch = realpathSync(mkdtempSync(join(tmpdir(), "moshi-session-worktree-")));
      try {
        // Copy before adding linked worktrees. Each case owns its refs, config and runner history.
        await execute("cp", [process.platform === "darwin" ? "-Rc" : "-R", template + "/.", scratch]);
        await use(checkout(scratch));
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  });

  beforeAll(() => {
    const { home, repo, git } = checkout(template);
    mkdirSync(home);
    mkdirSync(join(repo, "src", "backend"), { recursive: true });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    writeFileSync(join(repo, "README"), "base\n");
    writeFileSync(join(repo, "src", "backend", "lock.c"), "int lock;\n");
    writeFileSync(join(repo, ".gitignore"), ".env\nbuild/\n");
    writeFileSync(join(repo, ".worktreeinclude"), ".env\n");
    writeFileSync(join(repo, ".env"), "TOKEN=local\n");
    mkdirSync(join(repo, "build"));
    writeFileSync(join(repo, "build", "out.o"), "obj");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    git("branch", "pr-1423-review");
    git("checkout", "-q", "pr-1423-review");
    writeFileSync(join(repo, "README"), "review\n");
    git("commit", "-q", "-am", "review");
    git("checkout", "-q", "main");
    // An uncommitted change the worktree must leave alone.
    writeFileSync(join(repo, "README"), "uncommitted\n");
  });

  afterAll(() => rmSync(template, { recursive: true, force: true }));

  it("makes branch moshi/<id> under ~/.moshi/worktrees from HEAD, in the same subdirectory, with .worktreeinclude files", async ({ checkout: { home, repo, git, runner } }) => {
    const created = await createSessionWorktree(runner, host, join(repo, "src", "backend"), { id: "1a2b3c4d" });
    const path = join(home, ".moshi", "worktrees", "example-repo-1a2b3c4d");
    expect(created).toEqual({
      repo,
      main: repo,
      path,
      branch: "moshi/1a2b3c4d",
      base: git("rev-parse", "main"),
      cwd: join(path, "src", "backend"),
      included: 1,
    });
    expect(readFileSync(join(path, "README"), "utf8")).toBe("base\n");
    expect(readFileSync(join(path, ".env"), "utf8")).toBe("TOKEN=local\n");
    // Only what .worktreeinclude names is copied; other ignored files stay behind.
    expect(existsSync(join(path, "build", "out.o"))).toBe(false);
    // The user's checkout and its uncommitted change are untouched.
    expect(readFileSync(join(repo, "README"), "utf8")).toBe("uncommitted\n");
    expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    // The directory and the ref go to the host as arguments, never inside the script.
    expect(runner.calls.at(-1)?.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(runner.calls.at(-1)?.slice(3)).toEqual(["moshi-worktree", join(repo, "src", "backend"), "head", "", "1a2b3c4d", "", "2000", "moshi/1a2b3c4d", "once", "1a2b3c4d"]);
  });

  it("starts from the chosen branch and goes under a given root", async ({ checkout: { scratch, repo, git, runner } }) => {
    const root = join(scratch, "roots");
    const created = await createSessionWorktree(runner, host, repo, { id: "5e6f7a8b", baseRef: "refs/heads/pr-1423-review", root });
    expect(created.path).toBe(join(root, "example-repo-5e6f7a8b"));
    expect(created.cwd).toBe(created.path);
    expect(created.base).toBe(git("rev-parse", "pr-1423-review"));
    expect(readFileSync(join(created.path, "README"), "utf8")).toBe("review\n");
  });

  it("explains what it refuses, and leaves nothing behind", async ({ checkout: { home, repo, git, runner } }) => {
    await expect(createSessionWorktree(runner, host, home, { id: "aaaaaaaa" })).rejects.toThrow("不在 git 仓库里");
    await expect(createSessionWorktree(runner, host, repo, { id: "bbbbbbbb", baseRef: "refs/heads/gone" })).rejects.toThrow("分支 gone 已不存在");
    await createSessionWorktree(runner, host, join(repo, "src", "backend"), { id: "1a2b3c4d" });
    await expect(createSessionWorktree(runner, host, repo, { id: "1a2b3c4d" })).rejects.toThrow("已存在");
    await expect(createSessionWorktree(runner, host, repo, { id: "cccccccc", baseRef: "main; rm -rf /" })).rejects.toThrow("无效的分支");
    await expect(createSessionWorktree(runner, host, "relative/dir", { id: "dddddddd" })).rejects.toThrow("新 worktree 需要一个仓库里的目录");
    expect(git("branch", "--list", "moshi/bbbbbbbb")).toBe("");
  });

  it("says when the .worktreeinclude files could not be copied, and keeps the worktree", async ({ checkout: { scratch, env, runner } }) => {
    const locked = join(scratch, "locked");
    const run = async (...args: string[]) => (await execute("git", ["-C", locked, ...args], { env })).stdout.trim();
    mkdirSync(locked);
    await run("init", "-q", "-b", "main");
    writeFileSync(join(locked, ".gitignore"), ".env\n");
    writeFileSync(join(locked, ".worktreeinclude"), ".env\n");
    await run("add", ".");
    await run("-c", "user.email=t@e", "-c", "user.name=T", "commit", "-q", "-m", "base");
    writeFileSync(join(locked, ".env"), "SECRET=1\n");
    chmodSync(join(locked, ".env"), 0o000);
    try {
      const created = await createSessionWorktree(runner, host, locked, { id: "ffffffff" });
      expect(created).toMatchObject({ includeFailed: true, included: 0 });
      expect(existsSync(created.path)).toBe(true);
    } finally {
      chmodSync(join(locked, ".env"), 0o600);
    }
  });

  it("refuses a .worktreeinclude that matches too many files before making the worktree", async ({ checkout: { scratch, home, env, runner } }) => {
    const big = join(scratch, "big");
    const run = async (...args: string[]) => (await execute("git", ["-C", big, ...args], { env })).stdout.trim();
    mkdirSync(join(big, "cache"), { recursive: true });
    await run("init", "-q", "-b", "main");
    writeFileSync(join(big, ".gitignore"), "cache/\n");
    writeFileSync(join(big, ".worktreeinclude"), "cache/\n");
    await run("add", ".");
    await run("-c", "user.email=t@e", "-c", "user.name=T", "commit", "-q", "-m", "base");
    for (let index = 0; index < 2_001; index += 1) writeFileSync(join(big, "cache", `${index}`), "");
    await expect(createSessionWorktree(runner, host, big, { id: "eeeeeeee" })).rejects.toThrow("匹配了 2001 个文件");
    expect(existsSync(join(home, ".moshi", "worktrees", "big-eeeeeeee"))).toBe(false);
    expect(await run("branch", "--list", "moshi/eeeeeeee")).toBe("");
  });

  it("names the branch and folder after a task, numbered when taken", async ({ checkout: { home, repo, git, runner } }) => {
    const first = await createSessionWorktree(runner, host, repo, { id: "a1a1a1a1", taskName: "Fix login: 登录 bug" });
    expect(first).toMatchObject({ branch: "moshi/Fix-login-登录-bug", path: join(home, ".moshi", "worktrees", "example-repo-Fix-login-登录-bug") });
    const second = await createSessionWorktree(runner, host, repo, { id: "a2a2a2a2", taskName: "Fix login: 登录 bug" });
    expect(second).toMatchObject({ branch: "moshi/Fix-login-登录-bug-2", path: join(home, ".moshi", "worktrees", "example-repo-Fix-login-登录-bug-2") });
    expect(git("branch", "--list", "moshi/Fix-login-登录-bug*", "--format=%(refname:short)").split("\n")).toEqual(["moshi/Fix-login-登录-bug", "moshi/Fix-login-登录-bug-2"]);
    await expect(createSessionWorktree(runner, host, repo, { id: "a3a3a3a3", taskName: "!!! ///" })).rejects.toThrow("任务名里没有能用作分支名的字");
  });

  it("takes an explicit branch name as it is, and refuses one that exists", async ({ checkout: { home, repo, runner } }) => {
    const created = await createSessionWorktree(runner, host, repo, { id: "b1b1b1b1", branchName: "feature/explicit", taskName: "explicit" });
    expect(created).toMatchObject({ branch: "feature/explicit", path: join(home, ".moshi", "worktrees", "example-repo-explicit") });
    await expect(createSessionWorktree(runner, host, repo, { id: "b2b2b2b2", branchName: "feature/explicit" })).rejects.toThrow("分支 feature/explicit 已存在");
    await expect(createSessionWorktree(runner, host, repo, { id: "b3b3b3b3", branchName: "bad..name" })).rejects.toThrow("分支名不能含 ..");
    // The folder is numbered when only the folder is taken.
    const again = await createSessionWorktree(runner, host, repo, { id: "b4b4b4b4", branchName: "feature/other", taskName: "explicit" });
    expect(again).toMatchObject({ branch: "feature/other", path: join(home, ".moshi", "worktrees", "example-repo-explicit-2") });
  });

  it("starts from a commit", async ({ checkout: { repo, git, runner } }) => {
    const commit = git("rev-parse", "main");
    const created = await createSessionWorktree(runner, host, repo, { id: "c1c1c1c1", baseCommit: commit.slice(0, 10) });
    expect(created.base).toBe(commit);
    await expect(createSessionWorktree(runner, host, repo, { id: "c2c2c2c2", baseCommit: "deadbeef00" })).rejects.toThrow("找不到提交 deadbeef00");
    await expect(createSessionWorktree(runner, host, repo, { id: "c3c3c3c3", baseCommit: "HEAD~1" })).rejects.toThrow("十六进制");
    await expect(createSessionWorktree(runner, host, repo, { id: "c4c4c4c4", baseCommit: commit, baseRef: "refs/heads/main" })).rejects.toThrow("只能有一个起点");
  });

  it("fetches a remote branch before starting from it, and falls back to the copy on the host when the fetch fails", async ({ checkout: { scratch, repo, env, runner } }) => {
    const remote = join(scratch, "remote.git");
    const clone = join(scratch, "clone");
    const run = async (cwd: string, ...args: string[]) => (await execute("git", ["-C", cwd, ...args], { env })).stdout.trim();
    await execute("git", ["init", "-q", "--bare", remote], { env });
    await run(repo, "push", "-q", remote, "main:refs/heads/feature");
    await execute("git", ["clone", "-q", remote, clone], { env });
    await run(clone, "config", "user.email", "t@e");
    await run(clone, "config", "user.name", "T");
    await run(clone, "checkout", "-q", "feature");
    writeFileSync(join(clone, "NEW"), "new\n");
    await run(clone, "add", "NEW");
    await run(clone, "commit", "-q", "-m", "new on feature");
    await run(clone, "push", "-q", "origin", "feature");
    await run(repo, "remote", "add", "origin", remote);
    // The host has never fetched feature: only the fetch brings it.
    const created = await createSessionWorktree(runner, host, repo, { id: "d1d1d1d1", baseRemote: "refs/remotes/origin/feature" });
    expect(created.base).toBe(await run(clone, "rev-parse", "HEAD"));
    expect(created.fetchFailed).toBeUndefined();
    expect(readFileSync(join(created.path, "NEW"), "utf8")).toBe("new\n");
    // The new branch does not track the remote one.
    await expect(run(created.path, "rev-parse", "--abbrev-ref", "@{upstream}")).rejects.toThrow();
    await run(repo, "remote", "set-url", "origin", join(scratch, "gone.git"));
    const offline = await createSessionWorktree(runner, host, repo, { id: "d2d2d2d2", baseRemote: "refs/remotes/origin/feature" });
    expect(offline).toMatchObject({ base: created.base, fetchFailed: true });
    await expect(createSessionWorktree(runner, host, repo, { id: "d3d3d3d3", baseRemote: "refs/remotes/origin/nothing" })).rejects.toThrow("远程分支 origin/nothing 取不回来");
  });

  it("links shared directories that are ignored in the main checkout, and skips the others", async ({ checkout: { scratch, env, runner } }) => {
    const shared = join(scratch, "shared");
    const run = async (...args: string[]) => (await execute("git", ["-C", shared, ...args], { env })).stdout.trim();
    mkdirSync(join(shared, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(shared, "tracked"), { recursive: true });
    mkdirSync(join(scratch, "elsewhere-cache"), { recursive: true });
    await run("init", "-q", "-b", "main");
    writeFileSync(join(shared, ".gitignore"), "node_modules/\n.cache/\nlinked\nvendor-cache/\noutside-link\n");
    writeFileSync(join(shared, "tracked", "file"), "x\n");
    await run("add", ".");
    await run("-c", "user.email=t@e", "-c", "user.name=T", "commit", "-q", "-m", "base");
    writeFileSync(join(shared, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    writeFileSync(join(scratch, "elsewhere-cache", "data"), "cached\n");
    // A source that is itself a link (to a directory inside the main checkout) is linked, never
    // cloned; one that points out of the main checkout is refused.
    mkdirSync(join(shared, "vendor-cache"));
    writeFileSync(join(shared, "vendor-cache", "data"), "cached\n");
    symlinkSync(join(shared, "vendor-cache"), join(shared, "linked"));
    symlinkSync(join(scratch, "elsewhere-cache"), join(shared, "outside-link"));
    const created = await createSessionWorktree(runner, host, shared, { id: "e1e1e1e1" });
    expect(created.main).toBe(shared);
    expect(await resolveMainCheckout(runner, host, created.path)).toBe(shared);
    const provisioned = await provisionSessionWorktree(runner, host, {
      main: created.main,
      path: created.path,
      sharedDirectories: ["./node_modules/", "linked", "tracked", ".cache", "../escape", ".git", "outside-link"],
    });
    expect(provisioned.linked).toEqual([
      { path: "node_modules", mode: process.platform === "darwin" ? "clone" : "symlink" },
      { path: "linked", mode: "symlink" },
    ]);
    expect(readFileSync(join(created.path, "node_modules", "pkg", "index.js"), "utf8")).toBe("module.exports = 1;\n");
    expect(lstatSync(join(created.path, "linked")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(created.path, "linked", "data"), "utf8")).toBe("cached\n");
    expect(provisioned.skipped).toEqual([
      { path: "tracked", reason: "not-ignored" },
      { path: ".cache", reason: "missing" },
      { path: "outside-link", reason: "unsafe" },
    ]);
    expect(existsSync(join(created.path, "outside-link"))).toBe(false);
    expect(await run("-C", created.path, "status", "--porcelain")).toBe("");
    // Nothing shared twice, and what is already there is left alone.
    const again = await provisionSessionWorktree(runner, host, { main: created.main, path: created.path, sharedDirectories: ["linked"] });
    expect(again).toEqual({ linked: [], skipped: [{ path: "linked", reason: "exists" }] });

    // With cloning disabled a directory is linked; a `dir/` rule does not cover the
    // link, so it is excluded and the worktree stays clean.
    const linux = new LocalRunner({ ...env, MOSHI_NO_CLONE: "1" });
    // The user's own exclude file, its last rule without a newline: kept exactly as it is.
    writeFileSync(join(shared, ".git", "info", "exclude"), "# mine\n/secrets");
    const other = await createSessionWorktree(linux, host, shared, { id: "e3e3e3e3" });
    // An ignore rule without a trailing slash covers a symlink already: do not touch even the
    // missing final newline in the user's exclude file in that case.
    expect(await provisionSessionWorktree(linux, host, { main: other.main, path: other.path, sharedDirectories: ["linked"] }))
      .toEqual({ linked: [{ path: "linked", mode: "symlink" }], skipped: [] });
    expect(readFileSync(join(shared, ".git", "info", "exclude"), "utf8")).toBe("# mine\n/secrets");
    const linked = await provisionSessionWorktree(linux, host, { main: other.main, path: other.path, sharedDirectories: ["node_modules"] });
    expect(linked.linked).toEqual([{ path: "node_modules", mode: "symlink" }]);
    expect(lstatSync(join(other.path, "node_modules")).isSymbolicLink()).toBe(true);
    expect(await run("-C", other.path, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(shared, ".git", "info", "exclude"), "utf8")).toBe("# mine\n/secrets\n/node_modules\n");
    // Linking it again into another worktree does not repeat the line.
    const third = await createSessionWorktree(linux, host, shared, { id: "e4e4e4e4" });
    await provisionSessionWorktree(linux, host, { main: third.main, path: third.path, sharedDirectories: ["node_modules"] });
    expect(readFileSync(join(shared, ".git", "info", "exclude"), "utf8")).toBe("# mine\n/secrets\n/node_modules\n");
  });

  it("never writes outside the new worktree, and never shares a source that leaves the main checkout", async ({ checkout: { scratch, env, runner } }) => {
    const guarded = join(scratch, "guarded");
    const outside = join(scratch, "outside");
    const run = async (...args: string[]) => (await execute("git", ["-C", guarded, ...args], { env })).stdout.trim();
    mkdirSync(outside);
    mkdirSync(guarded);
    await run("init", "-q", "-b", "main");
    writeFileSync(join(guarded, ".gitignore"), "cache/\nescape\n");
    await run("add", ".");
    await run("-c", "user.email=t@e", "-c", "user.name=T", "commit", "-q", "-m", "base");
    // Another branch commits `cache` as a link to a directory outside.
    await run("checkout", "-q", "-b", "evil");
    symlinkSync(outside, join(guarded, "cache"));
    await run("add", "-f", "cache");
    await run("-c", "user.email=t@e", "-c", "user.name=T", "commit", "-q", "-m", "link");
    await run("checkout", "-q", "main");
    mkdirSync(join(guarded, "cache", "pkg"), { recursive: true });
    writeFileSync(join(guarded, "cache", "pkg", "data"), "main\n");
    // A source in the main checkout that is a link out of it.
    symlinkSync(outside, join(guarded, "escape"));
    for (const shared of [runner, new LocalRunner({ ...env, MOSHI_NO_CLONE: "1" })]) {
      const created = await createSessionWorktree(shared, host, guarded, { id: shared === runner ? "g1g1g1g1" : "g2g2g2g2", baseRef: "refs/heads/evil" });
      expect(lstatSync(join(created.path, "cache")).isSymbolicLink()).toBe(true);
      const provisioned = await provisionSessionWorktree(shared, host, { main: created.main, path: created.path, sharedDirectories: ["cache/pkg", "escape"] });
      expect(provisioned).toEqual({ linked: [], skipped: [{ path: "cache/pkg", reason: "unsafe" }, { path: "escape", reason: "unsafe" }] });
      expect(existsSync(join(outside, "pkg"))).toBe(false);
      expect(existsSync(join(created.path, "escape"))).toBe(false);
    }
  });

  describe.concurrent("against other writers", process.platform === "darwin" ? { timeout: 15_000 } : {}, () => {
    type Membership = { group?: string; passwd?: string } | "missing" | "failing";
    type Identity = { os: "Linux" | "Darwin"; user: string; group: string; uid: string; gid: string };
    const fixtureIdentity: Identity = { os: "Linux", user: "moshi-fixture-user", group: "moshi-fixture-user", uid: "73001", gid: "73002" };
    const { user, uid, gid } = fixtureIdentity;
    const alone = { group: `${user}:x:${gid}:`, passwd: `${user}:x:${uid}:${gid}::/home/${user}:/bin/sh` };
    const permissionCases: Array<{ label: string; membership: Membership; identity?: Partial<Identity>; accepted?: boolean }> = [
      { label: "Linux private group, sole implicit member", membership: alone, accepted: true },
      { label: "Linux private group, sole listed member", membership: { ...alone, group: `${user}:x:${gid}:${user}` }, accepted: true },
      { label: "Linux group with another listed member", membership: { ...alone, group: `${user}:x:${gid}:${user},bob` } },
      { label: "Linux group with another account's primary membership", membership: { ...alone, passwd: `${alone.passwd}\nbob:x:73003:${gid}::/home/bob:/bin/sh` } },
      { label: "Linux with unknown account membership", membership: { ...alone, passwd: "" } },
      { label: "Linux with failing getent", membership: "failing" },
      { label: "Linux without getent", membership: "missing" },
      { label: "macOS shared staff group", identity: { os: "Darwin", group: "staff" }, membership: { ...alone, group: `staff:x:${gid}:${user},bob` } },
    ];

    const tools = ["sh", "git", "awk", "wc", "tr", "ln", "readlink", "mkdir", "find"];
    const toolPaths = new Map(tools.map((name) => [name, execFileSync("/bin/sh", ["-c", 'command -v "$1"', "sh", name], { encoding: "utf8" }).trim()]));
    const realTool = (name: string) => toolPaths.get(name)!;

    function writers({ scratch, runner, env }: ReturnType<typeof checkout>) {
      const racy = join(scratch, "racy");
      const outside = join(scratch, "racy-outside");
      const shims = join(scratch, "racy-shims");
      let count = 0;
      const fresh = async (shared: RemoteCommandRunner = runner) => createSessionWorktree(shared, host, racy, { id: `r${String(++count).padStart(7, "0")}` });
      /**
       * A `mkdir`, `ln` or `cp` on PATH that first puts a link to `outside` at MOSHI_TEST_RACE_AT (as
       * another writer swapping it in between Moshi's check and its step), then runs the real one.
       */
      const racing = (tool: "mkdir" | "ln" | "cp", at: string): LocalRunner => {
        const bin = join(shims, tool);
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, tool), [
          "#!/bin/sh",
          'if [ ! -L "$MOSHI_TEST_RACE_AT" ]; then',
          '  [ -d "$MOSHI_TEST_RACE_AT" ] && /bin/rmdir "$MOSHI_TEST_RACE_AT" 2>/dev/null',
          '  [ -e "$MOSHI_TEST_RACE_AT" ] || /bin/ln -s "$MOSHI_TEST_RACE_TO" "$MOSHI_TEST_RACE_AT"',
          "fi",
          `exec /bin/${tool} "$@"`,
          "",
        ].join("\n"));
        chmodSync(join(bin, tool), 0o755);
        return new LocalRunner({ ...env, PATH: `${bin}:${process.env.PATH ?? ""}`, MOSHI_TEST_RACE_AT: at, MOSHI_TEST_RACE_TO: outside, ...(tool === "cp" ? {} : { MOSHI_NO_CLONE: "1" }) });
      };

      /**
       * Model the host identity and membership tools, including their absence, on an isolated PATH.
       * For these fixtures every scratch directory belongs to the modeled uid/gid; find still checks
       * the real mode bits. Neither the decision nor getent availability uses this machine's groups.
       */
      const provisioningIdentity = (membership: Membership, identity: Partial<Identity> = {}): LocalRunner => {
        const given = { ...fixtureIdentity, ...identity };
        const bin = join(shims, `identity-${++count}`);
        mkdirSync(bin, { recursive: true });
        const tool = (name: string, script: string): void => {
          writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
          chmodSync(join(bin, name), 0o755);
        };
        for (const name of ["sh", "git", "awk", "wc", "tr", "ln", "readlink", "mkdir"]) symlinkSync(realTool(name), join(bin, name));
        tool("id", String.raw`case "$1" in
  -u) printf '%s\n' "$MOSHI_TEST_UID" ;;
  -un) printf '%s\n' "$MOSHI_TEST_USER" ;;
  -g) printf '%s\n' "$MOSHI_TEST_GID" ;;
  -gn) printf '%s\n' "$MOSHI_TEST_GROUP_NAME" ;;
  *) exit 2 ;;
esac`);
        tool("uname", 'printf "%s\\n" "$MOSHI_TEST_OS"');
        tool("find", String.raw`directory=$1; shift 2
case "$1" in
  -user) [ "$2" = "$MOSHI_TEST_UID" ] || exit 1; shift 2 ;;
  -group) [ "$2" = "$MOSHI_TEST_GID" ] || exit 1; shift 2 ;;
esac
exec "$MOSHI_TEST_FIND" "$directory" -prune "$@"`);
        if (membership === "failing") tool("getent", "exit 2");
        else if (membership !== "missing") {
          tool("getent", String.raw`case "$1" in
  group) printf '%s\n' "$MOSHI_TEST_GROUP_ENTRY" ;;
  passwd) printf '%s\n' "$MOSHI_TEST_ACCOUNTS" ;;
  *) exit 2 ;;
esac`);
        }
        return new LocalRunner({
          ...env, PATH: bin, MOSHI_NO_CLONE: "1",
          MOSHI_TEST_OS: given.os, MOSHI_TEST_USER: given.user, MOSHI_TEST_GROUP_NAME: given.group,
          MOSHI_TEST_UID: given.uid, MOSHI_TEST_GID: given.gid, MOSHI_TEST_FIND: realTool("find"),
          MOSHI_TEST_GROUP_ENTRY: typeof membership === "object" ? membership.group ?? "" : "",
          MOSHI_TEST_ACCOUNTS: typeof membership === "object" ? membership.passwd ?? "" : "",
        });
      };

      return { fresh, racing, provisioningIdentity, racy, outside, env, runner };
    }

    beforeAll(() => {
      const racy = join(template, "racy");
      const { env } = checkout(template);
      const run = (...args: string[]) => execFileSync("git", ["-C", racy, ...args], { env });
      mkdirSync(join(racy, "node_modules", "pkg"), { recursive: true });
      mkdirSync(join(template, "racy-outside"));
      run("init", "-q", "-b", "main");
      writeFileSync(join(racy, ".gitignore"), "node_modules/\ndeep/\n");
      run("add", ".");
      run("-c", "user.email=t@e", "-c", "user.name=T", "commit", "-q", "-m", "base");
      writeFileSync(join(racy, "node_modules", "pkg", "index.js"), "1\n");
      mkdirSync(join(racy, "deep", "er", "cache"), { recursive: true });
    });

    it("refuses directories everyone may write to, in the worktree or around the source", async ({ checkout }) => {
      const { fresh, racy, runner } = writers(checkout);
      for (const target of ["worktree", "source"] as const) {
        const created = await fresh();
        const place = target === "worktree" ? created.path : join(racy, "node_modules");
        chmodSync(place, 0o757);
        try {
          expect(await provisionSessionWorktree(runner, host, { main: created.main, path: created.path, sharedDirectories: ["node_modules"] }), target)
            .toEqual({ linked: [], skipped: [{ path: "node_modules", reason: "unsafe" }] });
          expect(existsSync(join(created.path, "node_modules"))).toBe(false);
        } finally {
          chmodSync(place, 0o755);
        }
      }
    });

    it("keeps injected identity and missing membership tools independent of the executing machine", async ({ checkout }) => {
      const { provisioningIdentity } = writers(checkout);
      const shared = provisioningIdentity("missing", { os: "Darwin", group: "staff" });
      const result = await shared.run(host, ["sh", "-c", 'uname -s; id -un; id -gn; id -u; id -g; command -v getent || :']);
      expect(result.stdout).toBe("Darwin\nmoshi-fixture-user\nstaff\n73001\n73002\n");
    });

    it.for(permissionCases)("checks 0775 directories for $label", { timeout: 30_000 }, async ({ membership, identity, accepted }, { checkout }) => {
      const { fresh, provisioningIdentity, racy } = writers(checkout);
      const shared = provisioningIdentity(membership, identity);
      for (const target of ["worktree", "source"] as const) {
        const created = await fresh();
        const place = target === "worktree" ? created.path : join(racy, "node_modules");
        chmodSync(place, 0o775);
        try {
          expect(await provisionSessionWorktree(shared, host, { main: created.main, path: created.path, sharedDirectories: ["node_modules"] }), target)
            .toEqual(accepted
              ? { linked: [{ path: "node_modules", mode: "symlink" }], skipped: [] }
              : { linked: [], skipped: [{ path: "node_modules", reason: "group-writable" }] });
          expect(existsSync(join(created.path, "node_modules"))).toBe(Boolean(accepted));
        } finally {
          chmodSync(place, 0o755);
        }
      }
    });

    it("refuses a link already standing where the shared directory would go", async ({ checkout }) => {
      const { fresh, outside, runner } = writers(checkout);
      const created = await fresh();
      symlinkSync(outside, join(created.path, "node_modules"));
      expect(await provisionSessionWorktree(runner, host, { main: created.main, path: created.path, sharedDirectories: ["node_modules"] }))
        .toEqual({ linked: [], skipped: [{ path: "node_modules", reason: "unsafe" }] });
      expect(readdirSync(outside)).toEqual([]);
    });

    it("makes the directories above a shared one one level at a time, and stops when one turns into a link", async ({ checkout }) => {
      const { fresh, racing, outside, env } = writers(checkout);
      const created = await fresh();
      const shared = racing("mkdir", join(created.path, "deep"));
      expect(await provisionSessionWorktree(shared, host, { main: created.main, path: created.path, sharedDirectories: ["deep/er/cache"] }))
        .toEqual({ linked: [], skipped: [{ path: "deep/er/cache", reason: "unsafe" }] });
      expect(readdirSync(outside)).toEqual([]);
      // Untouched, the levels are made as real directories and the directory is linked.
      const plain = await fresh(new LocalRunner({ ...env, MOSHI_NO_CLONE: "1" }));
      expect(await provisionSessionWorktree(new LocalRunner({ ...env, MOSHI_NO_CLONE: "1" }), host, { main: plain.main, path: plain.path, sharedDirectories: ["deep/er/cache"] }))
        .toEqual({ linked: [{ path: "deep/er/cache", mode: "symlink" }], skipped: [] });
      expect(lstatSync(join(plain.path, "deep", "er")).isDirectory()).toBe(true);
    });

    it("never links through a name that turned into a link after the checks", async ({ checkout }) => {
      const { fresh, racing, outside } = writers(checkout);
      const created = await fresh();
      const shared = racing("ln", join(created.path, "node_modules"));
      expect(await provisionSessionWorktree(shared, host, { main: created.main, path: created.path, sharedDirectories: ["node_modules"] }))
        .toEqual({ linked: [], skipped: [{ path: "node_modules", reason: "unsafe" }] });
      expect(readdirSync(outside)).toEqual([]);
    });

    it.for(["success", "ext4", "partial", "no-T", "race", "empty", "off", "Darwin"])("shares node_modules on a modeled host (%s)", async (scenario, { checkout }) => {
      const { fresh, racy, outside, env } = writers(checkout);
      const created = await fresh();
      const src = join(racy, "node_modules");
      const dst = join(created.path, "node_modules");
      const bin = join(checkout.scratch, "tools");
      mkdirSync(bin);
      const tool = (name: string, script: string) => writeFileSync(join(bin, name), '#!/bin/sh\n' + script, { mode: 0o755 });
      tool("uname", scenario === "Darwin" ? "echo Darwin" : "echo Linux");
      tool("cp", String.raw`
echo "$1" >> "$LOG"
if [ "$1" = --reflink=always ]; then
  if [ "$CASE" = ext4 ]; then
    : > "$3"
    echo "failed to clone $2: Operation not supported" >&2
    exit 1
  fi
  exec /bin/cp "$2" "$3"
fi
[ "$1" = -a ] && [ "$2" = --reflink=always ] || exit 2
if [ "$CASE" = partial ]; then mkdir "$4/read-only"; echo incomplete > "$4/read-only/file"; chmod 555 "$4/read-only"; exit 1; fi
if [ "$CASE" = race ]; then ln -s "$OUTSIDE" "$DEST"; fi
# BSD cp can break hard links. Model Linux archive mode with tar on that host.
if [ "$MAC" = 1 ]; then tar -C "$3" -cf - . | tar -C "$4" -xf -
else /bin/cp -a "$3" "$4"; fi
`);
      tool("mv", String.raw`
[ "$1" = -n ] && [ "$2" = -T ] && [ "$CASE" != no-T ] || exit 1
[ ! -e "$4" ] && [ ! -L "$4" ] || exit 0
exec /bin/mv -n "$3" "$4"
`);
      const log = join(bin, "calls");
      const shared = new LocalRunner({
        ...env, PATH: `${bin}:${process.env.PATH}`, CASE: scenario, DEST: dst, OUTSIDE: outside, LOG: log,
        MAC: process.platform === "darwin" ? "1" : "0", MOSHI_NO_CLONE: "",
      });
      const file = join(src, "pkg", "index.js");
      if (scenario === "empty") writeFileSync(file, "");
      linkSync(file, join(src, "alias"));
      symlinkSync("pkg/index.js", join(src, "relative"));
      const disabled = scenario === "off" || scenario === "Darwin";
      // The runner records argv synchronously, before concurrent tests resume.
      if (disabled) setCowCopy(() => false);
      const pending = provisionSessionWorktree(shared, host, { main: created.main, path: created.path, sharedDirectories: ["node_modules"] });
      setCowCopy(undefined);
      const result = await pending;
      expect(readdirSync(created.path).filter((name) => name.startsWith(".moshi-share"))).toEqual([]);
      const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
      if (scenario === "success") {
        expect(result).toEqual({ linked: [{ path: "node_modules", mode: "clone" }], skipped: [], clones: { failed: 0, kib: expect.any(Number) } });
        expect(lstatSync(dst).isDirectory()).toBe(true);
        expect(readlinkSync(join(dst, "relative"))).toBe("pkg/index.js");
        expect(lstatSync(join(dst, "alias")).ino).toBe(lstatSync(join(dst, "pkg", "index.js")).ino);
        expect(lstatSync(join(dst, "alias")).ino).not.toBe(lstatSync(file).ino);
        expect(readFileSync(join(dst, "relative"), "utf8")).toBe("1\n");
      } else if (scenario === "race") {
        expect(result).toEqual({ linked: [], skipped: [{ path: "node_modules", reason: "unsafe" }], clones: { failed: 0, kib: expect.any(Number) } });
        expect(readdirSync(outside)).toEqual([]);
      } else {
        expect(result).toEqual({
          linked: [{ path: "node_modules", mode: "symlink" }], skipped: [],
          ...(scenario === "partial" ? { clones: { failed: 1, kib: 0 } } : {}),
        });
        expect(readlinkSync(dst)).toBe(src);
        if (disabled || scenario === "empty") expect(calls).toEqual([]);
        else if (scenario === "partial") expect(calls).toEqual(["--reflink=always", "-a"]);
        else expect(calls).toEqual(["--reflink=always"]);
      }
    });

    it.skipIf(process.platform !== "darwin")("clones under a fresh name and moves it into place only if the name is still free", async ({ checkout }) => {
      const { fresh, racing, outside, runner } = writers(checkout);
      const created = await fresh();
      const shared = racing("cp", join(created.path, "node_modules"));
      expect(await provisionSessionWorktree(shared, host, { main: created.main, path: created.path, sharedDirectories: ["node_modules"] }))
        .toMatchObject({ linked: [], skipped: [{ path: "node_modules", reason: "unsafe" }] });
      expect(readdirSync(outside)).toEqual([]);
      expect(readdirSync(created.path).filter((name) => name.startsWith(".moshi-share"))).toEqual([]);
      // Untouched, the clone lands under its own name, nothing left behind.
      const plain = await fresh();
      expect(await provisionSessionWorktree(runner, host, { main: plain.main, path: plain.path, sharedDirectories: ["node_modules"] }))
        .toEqual({ linked: [{ path: "node_modules", mode: "clone" }], skipped: [], clones: { failed: 0, kib: expect.any(Number) } });
      expect(lstatSync(join(plain.path, "node_modules")).isDirectory()).toBe(true);
      expect(readFileSync(join(plain.path, "node_modules", "pkg", "index.js"), "utf8")).toBe("1\n");
      expect(readdirSync(plain.path).filter((name) => name.startsWith(".moshi-share"))).toEqual([]);
    });
  });

  it("resolves the main checkout and refuses a directory outside git", async ({ checkout: { home, repo, runner } }) => {
    const created = await createSessionWorktree(runner, host, repo, { id: "m1m1m1m1" });
    expect(await resolveMainCheckout(runner, host, created.path)).toBe(repo);
    await expect(resolveMainCheckout(runner, host, home)).rejects.toMatchObject({ exitCode: 128 });
  });

  it("preserves a git failure status when finding the main checkout", async ({ checkout: { scratch, repo, env } }) => {
    // A git that fails at listing the worktrees must not read as "no repository".
    const bin = join(scratch, "failing-git");
    mkdirSync(bin, { recursive: true });
    const real = execFileSync("sh", ["-c", "command -v git"], { env, encoding: "utf8" }).trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" worktree "*) echo "fatal: broken" >&2; exit 128 ;; esac\nexec '${real.replace(/'/gu, "'\\''")}' "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    const broken = new LocalRunner({ ...env, PATH: `${bin}:${process.env.PATH ?? ""}` });
    await expect(resolveMainCheckout(broken, host, repo)).rejects.toMatchObject({ exitCode: 128 });
  });

  it("does not share a directory git tracks", async ({ checkout: { repo, runner } }) => {
    const created = await createSessionWorktree(runner, host, repo, { id: "e2e2e2e2" });
    const provisioned = await provisionSessionWorktree(runner, host, { main: created.main, path: created.path, sharedDirectories: ["src"] });
    expect(provisioned.skipped).toEqual([{ path: "src", reason: "not-ignored" }]);
  });

  it("writes the setup runner into the worktree's git directory, with the paths in its environment", async ({ checkout: { repo, env, git, runner } }) => {
    const created = await createSessionWorktree(runner, host, join(repo, "src"), { id: "f1f1f1f1" });
    const script = 'echo "root=$MOSHI_ROOT_PATH"\necho "tree=$MOSHI_WORKTREE_PATH name=$MOSHI_WORKSPACE_NAME"\npwd\n';
    const provisioned = await provisionSessionWorktree(runner, host, { main: created.main, path: created.path, sharedDirectories: [], setupScript: script });
    const gitDir = git("-C", created.path, "rev-parse", "--absolute-git-dir");
    expect(provisioned.setup).toEqual({ shell: "bash", runner: join(gitDir, "moshi-setup.sh") });
    expect(readFileSync(provisioned.setup!.runner, "utf8").endsWith(script)).toBe(true);
    // Run as the session's terminal would: from the subdirectory the session starts in.
    const { stdout: output } = await execute("bash", [provisioned.setup!.runner], { cwd: created.cwd, env });
    expect(output.split("\n")).toEqual([
      "[moshi] 正在运行这个仓库的设置脚本…",
      `root=${repo}`,
      `tree=${created.path} name=example-repo-f1f1f1f1`,
      created.path,
      "[moshi] 设置脚本已完成",
      "",
    ]);
    const failing = await provisionSessionWorktree(runner, host, { main: created.main, path: created.path, sharedDirectories: [], setupScript: "false\necho never\n" });
    let failure = "";
    try {
      await execute("bash", [failing.setup!.runner], { cwd: created.path, env });
    } catch (error) {
      failure = String((error as { stderr?: string }).stderr);
    }
    expect(failure).toContain("[moshi] 设置脚本失败（退出码 1），后面的命令没有运行");
    // The script travels on stdin; the argv holds only Moshi's own values.
    expect(runner.calls.at(-1)?.slice(3)).toEqual(["moshi-worktree-provision", created.main, created.path, "1", "1"]);
  });

  it("automatically shares existing gitignored node_modules when unconfigured, unless opted out or unconfirmed", async ({ checkout: { scratch, env, runner } }) => {
    const repo = join(scratch, "js-repo");
    const run = async (...args: string[]) => (await execute("git", ["-C", repo, ...args], { env })).stdout.trim();
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    await run("init", "-q", "-b", "main");
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n.cache/\n");
    writeFileSync(join(repo, "README"), "hello\n");
    await run("add", ".");
    await run("-c", "user.email=t@e", "-c", "user.name=T", "commit", "-q", "-m", "base");
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "module.exports = 42;\n");

    // Unconfigured repo: automatically shares main checkout's gitignored node_modules.
    const timed = { ...host };
    const timings: WorktreeTiming[] = [];
    setWorktreeTimingSink((timing, on) => { if (on === timed) timings.push(timing); });
    const auto = await prepareSessionWorktree(runner, timed, repo, {
      id: "a0000001",
      settings: async () => ({ sharedDirectories: [] }),
      terminal: true,
    });
    expect(timings).toEqual([{
      operation: "create", source: "session", ok: true, stagesMs: { create: expect.any(Number), provision: expect.any(Number) },
      totalMs: expect.any(Number),
      detail: {
        start: "head", shared: 1,
        cloned: lstatSync(join(auto.worktree.path, "node_modules")).isDirectory() ? 1 : 0,
        cloneFailed: 0, cloneKib: expect.any(Number),
      },
    }]);
    expect(auto.outcome.shared).toEqual({ linked: ["node_modules"], skipped: [] });
    expect(readFileSync(join(auto.worktree.path, "node_modules", "pkg", "index.js"), "utf8")).toBe("module.exports = 42;\n");

    // Opted out via disableAutoSharedDefaults: skips auto-sharing without running provision.
    const callsBeforeOptOut = runner.calls.length;
    const optedOut = await prepareSessionWorktree(runner, host, repo, {
      id: "a0000002",
      settings: async () => ({ sharedDirectories: [], disableAutoSharedDefaults: true }),
      terminal: true,
    });
    expect(runner.calls.length - callsBeforeOptOut).toBe(1);
    expect(optedOut.outcome.shared).toBeUndefined();
    expect(existsSync(join(optedOut.worktree.path, "node_modules"))).toBe(false);

    // Explicit sharedDirectories: honors only the user's configured list.
    const explicit = await prepareSessionWorktree(runner, host, repo, {
      id: "a0000003",
      settings: async () => ({ sharedDirectories: [".cache"] }),
      terminal: true,
    });
    expect(explicit.outcome.shared).toEqual({ linked: [], skipped: [{ path: ".cache", reason: "missing" }] });
    expect(existsSync(join(explicit.worktree.path, "node_modules"))).toBe(false);

    // Unconfirmed settings after host change: does not run provision or auto-share.
    const callsBeforeUnconfirmed = runner.calls.length;
    const unconfirmed = await prepareSessionWorktree(runner, host, repo, {
      id: "a0000004",
      settings: async () => ({ sharedDirectories: ["node_modules"], needsConfirmation: true }),
      terminal: true,
    });
    expect(runner.calls.length - callsBeforeUnconfirmed).toBe(1);
    expect(unconfirmed.outcome.settingsUnconfirmed).toBe(true);
    expect(unconfirmed.outcome.shared).toBeUndefined();
    expect(existsSync(join(unconfirmed.worktree.path, "node_modules"))).toBe(false);

    const unreadable = await prepareSessionWorktree(runner, host, repo, {
      id: "a0000006",
      settings: async () => { throw new Error("Settings unavailable"); },
      terminal: true,
    });
    expect(unreadable.outcome.shared).toBeUndefined();
    expect(existsSync(join(unreadable.worktree.path, "node_modules"))).toBe(false);
  });

  it("skips auto-sharing without extra provisioning when node_modules is absent", async ({ checkout: { repo, runner } }) => {
    const callsBefore = runner.calls.length;
    const prepared = await prepareSessionWorktree(runner, host, repo, {
      id: "a0000005",
      settings: async () => ({ sharedDirectories: [] }),
      terminal: true,
    });
    expect(runner.calls.length - callsBefore).toBe(1);
    expect(prepared.outcome.shared).toBeUndefined();
  });
});
