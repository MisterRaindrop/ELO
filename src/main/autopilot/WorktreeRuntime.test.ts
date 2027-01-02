import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AutopilotProject, RunWorktreeInfo } from "../../shared/autopilot-contracts";
import type { HostRecord } from "../../shared/contracts";
import { gitDiscards } from "../worktrees/worktree-guard-fixture";
import { setWorktreeTimingSink, type WorktreeTiming } from "../health/worktree-timing";
import type { RemoteCommandRunner } from "../remote";
import { DirectLockBusyError, WorktreeRuntime, shortRunId, type ManagedRunWorktree } from "./WorktreeRuntime";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

async function initGitRepo(): Promise<string> {
  const repo = await makeTempDir("moshi-wt-repo-");
  gitSync(repo, ["init", "-b", "main"]);
  gitSync(repo, ["config", "user.name", "Test User"]);
  gitSync(repo, ["config", "user.email", "test@example.com"]);
  await writeFile(join(repo, ".gitignore"), "node_modules/\n.env\n.env.local\nsecret.key\n", "utf8");
  await writeFile(join(repo, "README.md"), "# Demo\nline 2\n", "utf8");
  await writeFile(join(repo, "old.txt"), "keep or rename\n", "utf8");
  await writeFile(join(repo, "drop.txt"), "to be deleted\n", "utf8");
  gitSync(repo, ["add", "-A"]);
  gitSync(repo, ["commit", "-m", "initial commit"]);
  return repo;
}

function makeProject(overrides: Partial<AutopilotProject> = {}): AutopilotProject {
  const now = "2026-06-01T00:00:00.000Z";
  return {
    id: "proj-1",
    name: "Demo Repo",
    location: { kind: "local" },
    path: "/tmp/demo",
    isolation: "worktree",
    defaultBackend: "claude",
    verifyCommands: [],
    symlinks: [],
    copyIgnored: [],
    setupCommands: [],
    crossReviewEnabled: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

const remoteHost: HostRecord = {
  id: "host-gpu",
  displayName: "GPU Box",
  address: "10.0.0.9",
  sshPort: 22,
  username: "ubuntu",
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

let discards: ReturnType<typeof gitDiscards>;
beforeEach(() => { discards = gitDiscards(); });

describe("WorktreeRuntime (local)", () => {
  it("computes deterministic, collision-free 8-hex SHA-256 shortRunId values", () => {
    const expected = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 8);
    expect(shortRunId("run-ABCDEF12-3456")).toBe(expected("run-ABCDEF12-3456"));
    expect(shortRunId("ap_9988776655")).toBe(expected("ap_9988776655"));
    expect(shortRunId("run-12345678")).toMatch(/^[0-9a-f]{8}$/u);

    // IDs sharing a long prefix must NEVER collide on branch/worktree names
    const parentId = shortRunId("run-12345678");
    const subWorkerId = shortRunId("run-12345678-sw-abcd");
    expect(parentId).not.toBe(subWorkerId);
    expect(shortRunId("run-12345678")).toBe(parentId);
  });

  it("supports idempotent acquireLock and throws DirectLockBusyError on conflict", () => {
    const runtime = new WorktreeRuntime({ worktreeRoot: "/tmp/unused" });

    runtime.acquireLock("proj-lock", "run-a");
    expect(runtime.getLockHolder("proj-lock")).toBe("run-a");

    // Re-acquiring by the same runId succeeds idempotently
    expect(() => runtime.acquireLock("proj-lock", "run-a")).not.toThrow();
    expect(runtime.getLockHolder("proj-lock")).toBe("run-a");

    // Another runId throws DirectLockBusyError with projectId + holderRunId
    try {
      runtime.acquireLock("proj-lock", "run-b");
      expect.unreachable("Expected DirectLockBusyError");
    } catch (err) {
      expect(err).toBeInstanceOf(DirectLockBusyError);
      expect((err as DirectLockBusyError).projectId).toBe("proj-lock");
      expect((err as DirectLockBusyError).holderRunId).toBe("run-a");
    }

    // Releasing allows run-b to acquire
    runtime.releaseLock("proj-lock", "run-a");
    runtime.acquireLock("proj-lock", "run-b");
    expect(runtime.getLockHolder("proj-lock")).toBe("run-b");
  });

  it("returns project path directly for readOnly runs without creating a worktree or lock", async () => {
    const repo = await initGitRepo();
    const wtRoot = await makeTempDir("moshi-wt-root-");
    const runtime = new WorktreeRuntime({ worktreeRoot: wtRoot });
    const project = makeProject({ path: repo, isolation: "direct_lock" });

    const info = await runtime.prepare(project, "run-ro-1", true);
    expect(info).toEqual({
      mode: "direct_lock",
      location: { kind: "local" },
      repoPath: repo,
      workPath: repo,
    });
    expect(runtime.getLockHolder(project.id)).toBeUndefined();
  });

  it("enforces exclusive per-project direct_lock and safe releaseLock", async () => {
    const repo = await initGitRepo();
    const wtRoot = await makeTempDir("moshi-wt-root-");
    const runtime = new WorktreeRuntime({ worktreeRoot: wtRoot });
    const project = makeProject({ path: repo, isolation: "direct_lock" });

    const lock1 = await runtime.prepare(project, "run-1", false);
    expect(lock1.mode).toBe("direct_lock");
    expect(lock1.workPath).toBe(repo);
    expect(lock1.branch).toBe("main");
    expect(lock1.baseCommit).toBeTruthy();

    // Same run re-acquiring is allowed
    await expect(runtime.prepare(project, "run-1", false)).resolves.toMatchObject({
      mode: "direct_lock",
      workPath: repo,
    });

    // Different run is rejected with DirectLockBusyError
    await expect(runtime.prepare(project, "run-2", false)).rejects.toBeInstanceOf(DirectLockBusyError);

    // Wrong run cannot release another run's lock
    runtime.releaseLock(project.id, "run-2");
    expect(runtime.getLockHolder(project.id)).toBe("run-1");

    // Holder releases lock, allowing run-2 to acquire it
    runtime.releaseLock(project.id, "run-1");
    expect(runtime.getLockHolder(project.id)).toBeUndefined();
    const lock2 = await runtime.prepare(project, "run-2", false);
    expect(lock2.workPath).toBe(repo);
  });

  it("creates local worktree with symlinks, copyIgnored + .worktreeinclude, and setupCommands", async () => {
    const repo = await initGitRepo();
    const wtRoot = await makeTempDir("moshi-wt-root-");

    // Prepare ignored shared dir, ignored files, .worktreeinclude, and an untracked non-ignored file
    await mkdir(join(repo, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(repo, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");
    await writeFile(join(repo, ".env"), "API_KEY=secret\n", "utf8");
    await writeFile(join(repo, "secret.key"), "private-key\n", "utf8");
    await writeFile(join(repo, ".worktreeinclude"), "secret.key\n", "utf8");
    await writeFile(join(repo, "not-ignored.txt"), "should not copy\n", "utf8");

    const project = makeProject({
      path: repo,
      isolation: "worktree",
      baseBranch: "main",
      symlinks: ["node_modules", "missing_dir", "../escape", "/etc/passwd", ".git", "README.md"],
      copyIgnored: [".env", "not-ignored.txt"],
      setupCommands: ["echo setup-ok > .setup-marker"],
    });

    const runtime = new WorktreeRuntime({ worktreeRoot: wtRoot });
    const wt = await runtime.prepare(project, "run-1234abcd", false);

    expect(wt.mode).toBe("worktree");
    expect(wt.branch).toBe(`moshi/ap-${shortRunId("run-1234abcd")}`);
    expect(wt.workPath).not.toBe(repo);
    expect(wt.symlinked).toEqual(["node_modules"]);
    expect(wt.copiedIgnored).toBe(2); // .env + secret.key (not-ignored.txt excluded by check-ignore)

    // Verify symlink created and unsafe/existing paths skipped
    const nmStat = await lstat(join(wt.workPath, "node_modules"));
    expect(nmStat.isSymbolicLink()).toBe(true);

    // Verify ignored files copied, non-ignored untracked file NOT copied
    expect(await readFile(join(wt.workPath, ".env"), "utf8")).toBe("API_KEY=secret\n");
    expect(await readFile(join(wt.workPath, "secret.key"), "utf8")).toBe("private-key\n");
    expect(existsSync(join(wt.workPath, "not-ignored.txt"))).toBe(false);

    // Verify setup command ran inside workPath
    expect((await readFile(join(wt.workPath, ".setup-marker"), "utf8")).trim()).toBe("setup-ok");

    // Clean worktree with force because .setup-marker is untracked
    await expect(runtime.cleanWorktree(project, wt, false)).rejects.toThrow(/uncommitted changes/i);
    await runtime.cleanWorktree(project, wt, true);
    expect(existsSync(wt.workPath)).toBe(false);
  });

  it("rolls back dirty worktree contents and its temporary branch without touching the main checkout", async () => {
    const repo = await initGitRepo();
    await mkdir(join(repo, "sub"));
    await writeFile(join(repo, "sub", "tracked.txt"), "base\n");
    gitSync(repo, ["add", "sub"]);
    gitSync(repo, ["commit", "-m", "subdirectory fixture"]);
    await writeFile(join(repo, "README.md"), "user edit\n");
    const runtime = new WorktreeRuntime({ worktreeRoot: await makeTempDir("moshi-wt-root-") });
    const project = makeProject({ path: join(repo, "sub") });
    const worktree = await runtime.prepare(project, "dirty-run", false);
    await writeFile(join(worktree.workPath, "tracked.txt"), "failed edit\n");
    await writeFile(join(worktree.workPath, "untracked"), "failed new file\n");
    gitSync(worktree.workPath, ["add", "tracked.txt"]);

    await expect(runtime.rollback(project, worktree)).resolves.toEqual({ status: "removed" });
    expect(existsSync(worktree.rootPath!)).toBe(false);
    expect(gitSync(repo, ["for-each-ref", "--format=%(refname)", `refs/heads/${worktree.branch}`, worktree.ownerRef!])).toBe("");
    expect(await readFile(join(repo, "README.md"), "utf8")).toBe("user edit\n");
    expect(await readFile(join(repo, "sub", "tracked.txt"), "utf8")).toBe("base\n");
    await expect(runtime.rollback(project, worktree)).resolves.toEqual({ status: "absent" });
  });

  it("removes an owned checkout and branch when a setup command throws", async () => {
    const repo = await initGitRepo();
    const root = await makeTempDir("moshi-wt-root-");
    const runtime = new WorktreeRuntime({ worktreeRoot: root });
    const project = makeProject({ path: repo, setupCommands: ["echo dirty > failed.txt; exit 7"] });

    await expect(runtime.prepare(project, "setup-failure", false)).rejects.toThrow(/Setup command failed.*worktree rollback: removed/u);
    expect(gitSync(repo, ["worktree", "list", "--porcelain"])).not.toContain(root);
    expect(gitSync(repo, ["branch", "--list", "moshi/*"])).toBe("");
  });

  it("removes the read-only directories a failed setup left, too", async () => {
    const repo = await initGitRepo();
    const root = await makeTempDir("moshi-wt-root-");
    const runtime = new WorktreeRuntime({ worktreeRoot: root });
    const project = makeProject({ path: repo, setupCommands: ["mkdir -p node_modules/a/b; touch node_modules/a/b/c; chmod -R a-w node_modules/a; exit 7"] });

    await expect(runtime.prepare(project, "read-only", false)).rejects.toThrow(/Setup command failed.*worktree rollback: removed/u);
    expect(readdirSync(root)).toEqual([]);
    expect(gitSync(repo, ["branch", "--list", "moshi/*"])).toBe("");
  });

  it("cleans up when git worktree add itself fails after creating the checkout", async () => {
    const repo = await initGitRepo();
    const hook = join(repo, ".git", "hooks", "post-checkout");
    await writeFile(hook, "#!/bin/sh\necho checkout-failed >&2\nexit 3\n");
    await chmod(hook, 0o755);
    const worktreeRoot = await makeTempDir("moshi-wt-root-");
    const runtime = new WorktreeRuntime({ worktreeRoot });
    const project = makeProject({ path: repo });

    await expect(runtime.prepare(project, "checkout-failure", false)).rejects.toThrow(/checkout-failed.*worktree rollback: removed/su);
    expect(gitSync(repo, ["worktree", "list", "--porcelain"])).not.toContain("moshi-wt-root-");
    expect(gitSync(repo, ["branch", "--list", "moshi/*"])).toBe("");
  });

  it("preserves a pre-existing branch at the exact expected name and base commit", async () => {
    const repo = await initGitRepo();
    const runtime = new WorktreeRuntime({ worktreeRoot: await makeTempDir("moshi-wt-root-") });
    const project = makeProject({ path: repo });
    const branch = `moshi/ap-${shortRunId("collision")}`;
    const base = gitSync(repo, ["rev-parse", "HEAD"]);
    gitSync(repo, ["branch", branch, base]);
    let checkpoint: ManagedRunWorktree | undefined;

    await expect(runtime.prepare(project, "collision", false, (pending) => { checkpoint = pending; }))
      .rejects.toThrow(/reference already exists/u);
    await expect(runtime.rollback(project, checkpoint!)).resolves.toEqual({ status: "absent" });
    expect(gitSync(repo, ["rev-parse", `refs/heads/${branch}`])).toBe(base);
  });

  it.each(["missing directory", "already removed"])("cleans the branch when the checkout is %s", async (condition) => {
    const repo = await initGitRepo();
    const runtime = new WorktreeRuntime({ worktreeRoot: await makeTempDir("moshi-wt-root-") });
    const project = makeProject({ path: repo });
    const worktree = await runtime.prepare(project, condition, false);
    if (condition === "missing directory") {
      await rm(worktree.rootPath!, { recursive: true });
    } else {
      gitSync(repo, ["worktree", "remove", worktree.rootPath!]);
    }

    await expect(runtime.rollback(project, worktree)).resolves.toEqual({ status: "removed" });
    expect(gitSync(repo, ["branch", "--list", "moshi/*"])).toBe("");
  });

  it("preserves a locked worktree and its dirty files", async () => {
    const repo = await initGitRepo();
    const runtime = new WorktreeRuntime({ worktreeRoot: await makeTempDir("moshi-wt-root-") });
    const project = makeProject({ path: repo });
    const worktree = await runtime.prepare(project, "locked", false);
    await writeFile(join(worktree.workPath, "unfinished.txt"), "keep me");
    gitSync(repo, ["worktree", "lock", "--reason", "manual inspection", worktree.rootPath!]);

    await expect(runtime.rollback(project, worktree)).resolves.toMatchObject({ status: "preserved", reason: expect.stringContaining("locked") });
    expect(await readFile(join(worktree.workPath, "unfinished.txt"), "utf8")).toBe("keep me");
    expect(gitSync(repo, ["rev-parse", worktree.branch!])).toBe(worktree.baseCommit);
  });

  it("preserves a worktree that holds another repository", async () => {
    const repo = await initGitRepo();
    await writeFile(join(repo, ".gitignore"), "vendor/\n");
    gitSync(repo, ["add", ".gitignore"]);
    gitSync(repo, ["commit", "-m", "ignore"]);
    const runtime = new WorktreeRuntime({ worktreeRoot: await makeTempDir("moshi-wt-root-") });
    const project = makeProject({ path: repo, setupCommands: ["git init -q vendor/tool && exit 3"] });

    await expect(runtime.prepare(project, "nested", false)).rejects.toThrow(/worktree rollback: The worktree contains another repository: .*vendor\/tool/u);
    expect(gitSync(repo, ["worktree", "list", "--porcelain"])).toContain(shortRunId("nested"));
  });

  it("preserves a submodule's own commit when git cannot read the worktree's status", async () => {
    const library = await initGitRepo();
    const repo = await initGitRepo();
    gitSync(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "lib"]);
    gitSync(repo, ["commit", "-m", "submodule"]);
    const runtime = new WorktreeRuntime({ worktreeRoot: await makeTempDir("moshi-wt-root-") });
    const project = makeProject({ path: repo, setupCommands: [[
      "git -c protocol.file.allow=always submodule update -q --init",
      "git -C lib -c user.name=Test -c user.email=test@example.com commit -q --allow-empty -m 'only here'",
      "git submodule deinit -q -f lib",
      "printf damaged > \"$(git rev-parse --git-path index)\"",
      "exit 3",
    ].join(" && ")] });

    await expect(runtime.prepare(project, "submodule", false)).rejects.toThrow(/worktree rollback: Moshi could not check/u);
    const [, checkout] = gitSync(repo, ["worktree", "list", "--porcelain"]).match(/^worktree (.*moshi-wt-root-.*)$/mu)!;
    const lib = join(gitSync(checkout!, ["rev-parse", "--absolute-git-dir"]), "modules", "lib");
    expect(gitSync(lib, ["--work-tree=/", "log", "--all", "--format=%s", "HEAD", "--"])).toContain("only here");
  });

  it("preserves a commit made on a detached HEAD while it looks", async () => {
    const repo = await initGitRepo();
    const runtime = new WorktreeRuntime({ worktreeRoot: await makeTempDir("moshi-wt-root-") });
    const project = makeProject({ path: repo });
    const worktree = await runtime.prepare(project, "detached", false);
    vi.spyOn(runtime as unknown as { bystanders(): Promise<undefined> }, "bystanders").mockImplementation(async () => {
      gitSync(worktree.rootPath!, ["checkout", "-q", "--detach"]);
      gitSync(worktree.rootPath!, ["commit", "-q", "--allow-empty", "-m", "only here"]);
      return undefined;
    });
    await expect(runtime.rollback(project, worktree)).resolves.toMatchObject({ status: "preserved" });
    expect(existsSync(worktree.rootPath!)).toBe(true);
  });

  it("preserves the branch after its commits have already been merged", async () => {
    const repo = await initGitRepo();
    const runtime = new WorktreeRuntime({ worktreeRoot: await makeTempDir("moshi-wt-root-") });
    const project = makeProject({ path: repo });
    const worktree = await runtime.prepare(project, "merged", false);
    await writeFile(join(worktree.workPath, "feature.txt"), "merged fix");
    const { commitSha } = await runtime.commit(project, worktree, "fix");
    await runtime.mergeToBase(project, worktree, "main");

    await expect(runtime.rollback(project, worktree)).resolves.toMatchObject({ status: "preserved" });
    expect(gitSync(repo, ["rev-parse", worktree.branch!])).toBe(commitSha);
    expect(existsSync(worktree.workPath)).toBe(true);
  });

  it("keeps a dirty failed checkout when debug preservation is configured", async () => {
    const repo = await initGitRepo();
    const worktreeRoot = await makeTempDir("moshi-wt-root-");
    const runtime = new WorktreeRuntime({ worktreeRoot, keepWorktreeOnFailure: true });
    const project = makeProject({ path: repo });
    const worktree = await runtime.prepare(project, "preserve", false);
    await writeFile(join(worktree.workPath, "debug.txt"), "failure evidence");

    await expect(runtime.rollback(project, worktree)).resolves.toMatchObject({ status: "preserved" });
    expect(await readFile(join(worktree.workPath, "debug.txt"), "utf8")).toBe("failure evidence");
  });

  it("reads diff including modified, deleted, renamed, untracked files and respects maxBytes", async () => {
    const repo = await initGitRepo();
    const wtRoot = await makeTempDir("moshi-wt-root-");
    const project = makeProject({ path: repo, isolation: "worktree" });
    const runtime = new WorktreeRuntime({ worktreeRoot: wtRoot });
    const wt = await runtime.prepare(project, "run-diff0001", false);

    // Make various changes: modify, rename, delete, untracked
    await writeFile(join(wt.workPath, "README.md"), "# Demo\nline 2\nline 3 added\n", "utf8");
    gitSync(wt.workPath, ["mv", "old.txt", "renamed.txt"]);
    gitSync(wt.workPath, ["rm", "drop.txt"]);
    await writeFile(join(wt.workPath, "brand-new.ts"), "export const x = 1;\nexport const y = 2;\n", "utf8");

    const diff = await runtime.readDiff(project, wt, 512 * 1024, "run-diff0001");
    expect(diff.runId).toBe("run-diff0001");
    expect(diff.branch).toBe(`moshi/ap-${shortRunId("run-diff0001")}`);
    expect(diff.truncated).toBeUndefined();

    const byPath = new Map(diff.files.map((f) => [f.path, f]));
    expect(byPath.get("README.md")).toMatchObject({ status: "modified", additions: 1, deletions: 0 });
    expect(byPath.get("renamed.txt")).toMatchObject({ status: "renamed", oldPath: "old.txt" });
    expect(byPath.get("drop.txt")).toMatchObject({ status: "deleted", deletions: 1 });
    expect(byPath.get("brand-new.ts")).toMatchObject({ status: "untracked", additions: 2, deletions: 0 });

    expect(diff.patches["README.md"]).toContain("+line 3 added");
    expect(diff.patches["brand-new.ts"]).toContain("+export const x = 1;");

    // Tiny byte budget triggers truncation while keeping full file list
    const smallDiff = await runtime.readDiff(project, wt, 80, "run-diff0001");
    expect(smallDiff.truncated).toBe(true);
    expect(smallDiff.files).toHaveLength(diff.files.length);

    await runtime.cleanWorktree(project, wt, true);
  });

  it("commits, pushes to origin, merges to base branch, and cleans worktree", { timeout: 20_000 }, async () => {
    const repo = await initGitRepo();
    const bareRemote = await makeTempDir("moshi-wt-bare-");
    gitSync(bareRemote, ["init", "--bare"]);
    gitSync(repo, ["remote", "add", "origin", bareRemote]);
    gitSync(repo, ["push", "-u", "origin", "main"]);

    const wtRoot = await makeTempDir("moshi-wt-root-");
    const project = makeProject({ path: repo, isolation: "worktree", baseBranch: "main" });
    const runtime = new WorktreeRuntime({ worktreeRoot: wtRoot });
    const wt = await runtime.prepare(project, "run-ship0001", false);

    // Reject empty commit message or clean worktree commit
    await expect(runtime.commit(project, wt, "   ")).rejects.toThrow(/empty/i);
    await expect(runtime.commit(project, wt, "Nothing changed")).rejects.toThrow(/No uncommitted changes/i);

    // Make edit, commit, push, merge, clean
    await writeFile(join(wt.workPath, "feature.txt"), "hello autopilot\n", "utf8");

    // Merging before committing should fail
    await expect(runtime.mergeToBase(project, wt)).rejects.toThrow(/uncommitted changes/i);

    const { commitSha } = await runtime.commit(project, wt, "feat: add feature.txt");
    expect(commitSha).toMatch(/^[0-9a-f]{40}$/u);

    const pushed = await runtime.pushBranch(project, wt);
    expect(pushed.branch).toBe(`moshi/ap-${shortRunId("run-ship0001")}`);
    expect(gitSync(bareRemote, ["rev-parse", `refs/heads/${pushed.branch}`])).toBe(commitSha);

    const merged = await runtime.mergeToBase(project, wt, "main");
    expect(merged.commitSha).toBe(commitSha);
    expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("hello autopilot\n");

    // Clean worktree succeeds without force once committed
    await runtime.cleanWorktree(project, wt, false);
    expect(existsSync(wt.workPath)).toBe(false);

    // cleanWorktree on direct_lock is a safe no-op
    await runtime.cleanWorktree(project, { mode: "direct_lock", repoPath: repo, workPath: repo }, true);
    expect(existsSync(repo)).toBe(true);
  });

  it("does not merge or push without the commits made on another branch or a detached HEAD", async () => {
    for (const [name, leave, where] of [["switched", "git checkout -q -b elsewhere", "elsewhere"], ["detached", "git checkout -q --detach", "detached HEAD"]] as const) {
      const repo = await initGitRepo();
      const remote = await makeTempDir("moshi-wt-bare-");
      gitSync(remote, ["init", "-q", "--bare"]);
      gitSync(repo, ["remote", "add", "origin", remote]);
      const base = gitSync(repo, ["rev-parse", "main"]);
      const runtime = new WorktreeRuntime({ worktreeRoot: await makeTempDir("moshi-wt-root-") });
      const project = makeProject({ path: repo, baseBranch: "main", setupCommands: [leave] });
      const wt = await runtime.prepare(project, name, false);
      await writeFile(join(wt.workPath, "feature.txt"), "x\n");
      const { commitSha } = await runtime.commit(project, wt, "feat: x");

      await expect(runtime.mergeToBase(project, wt, "main")).rejects.toThrow(where);
      await expect(runtime.pushBranch(project, wt)).rejects.toThrow(where);
      expect(gitSync(repo, ["rev-parse", "main"])).toBe(base);
      expect(gitSync(remote, ["for-each-ref"])).toBe("");

      // Once the run's branch has them, it does not matter what is checked out.
      gitSync(repo, ["branch", "-f", wt.branch!, commitSha]);
      await runtime.pushBranch(project, wt);
      expect(await runtime.mergeToBase(project, wt, "main")).toEqual({ commitSha });
    }
  });

  it("times creation by stage, also when setup fails", async () => {
    const timings: WorktreeTiming[] = [];
    setWorktreeTimingSink((timing) => timings.push(timing));
    try {
      const runtime = new WorktreeRuntime({ worktreeRoot: await makeTempDir("moshi-wt-root-") });
      const project = makeProject({ path: await initGitRepo(), isolation: "worktree", setupCommands: ["true"] });
      await runtime.prepare(project, "run-timed001", false);
      await expect(runtime.prepare({ ...project, setupCommands: ["exit 3"] }, "run-timed002", false)).rejects.toThrow("Setup command failed");
    } finally {
      setWorktreeTimingSink(undefined);
    }
    expect(timings.map(({ operation, source, ok, stagesMs }) => [operation, source, ok, Object.keys(stagesMs)])).toEqual([
      ["create", "autopilot", true, ["create", "copy", "setup"]],
      ["create", "autopilot", false, ["create", "copy", "setup"]],
    ]);
  });

  it("drops only its own record: another worktree whose directory is missing keeps its own", async () => {
    const repo = await initGitRepo();
    const elsewhere = await makeTempDir("moshi-wt-unmounted-");
    const unmounted = join(elsewhere, "checkout");
    gitSync(repo, ["worktree", "add", "--detach", unmounted]);
    await writeFile(join(unmounted, "only-here.txt"), "x\n", "utf8");
    gitSync(unmounted, ["add", "-A"]);
    gitSync(unmounted, ["commit", "-m", "only on this detached HEAD"]);
    const commit = gitSync(unmounted, ["rev-parse", "HEAD"]);
    // An unplugged disk: the directory is away for now, git's record names its only commit.
    await rename(unmounted, join(elsewhere, "away"));

    const runtime = new WorktreeRuntime({ worktreeRoot: await makeTempDir("moshi-wt-root-") });
    const project = makeProject({ path: repo, isolation: "worktree" });
    const wt = await runtime.prepare(project, "run-prune001", false);
    await runtime.cleanWorktree(project, wt, true);

    const listed = gitSync(repo, ["worktree", "list", "--porcelain"]);
    expect(listed).not.toContain(wt.workPath);
    expect(listed).toContain(commit);
  });

  it("detects uncommitted changes accurately via hasUncommittedChanges", async () => {
    const repo = await initGitRepo();
    const wtRoot = await makeTempDir("moshi-wt-root-");
    const project = makeProject({ path: repo, isolation: "worktree" });
    const runtime = new WorktreeRuntime({ worktreeRoot: wtRoot });
    const wt = await runtime.prepare(project, "run-dirty-check", false);

    // Initially clean
    expect(await runtime.hasUncommittedChanges(project, wt)).toBe(false);

    // Untracked file makes it dirty
    await writeFile(join(wt.workPath, "untracked.txt"), "hello\n", "utf8");
    expect(await runtime.hasUncommittedChanges(project, wt)).toBe(true);

    // Committing makes it clean again
    await runtime.commit(project, wt, "add untracked");
    expect(await runtime.hasUncommittedChanges(project, wt)).toBe(false);

    // Modifying a tracked file makes it dirty
    await writeFile(join(wt.workPath, "README.md"), "# Modified\n", "utf8");
    expect(await runtime.hasUncommittedChanges(project, wt)).toBe(true);

    await runtime.cleanWorktree(project, wt, true);
  });

  it("reads consistent diffs and patches when project.path is a subdirectory of a git repo", async () => {
    const repo = await initGitRepo();
    const subDir = join(repo, "src");
    await mkdir(subDir, { recursive: true });
    await writeFile(join(subDir, "app.ts"), "export const v = 1;\n", "utf8");
    await writeFile(join(subDir, "old.ts"), "export const oldName = true;\n", "utf8");
    gitSync(repo, ["add", "-A"]);
    gitSync(repo, ["commit", "-m", "add src subdirectory"]);

    const wtRoot = await makeTempDir("moshi-wt-root-");
    const project = makeProject({ path: subDir, isolation: "worktree" });
    const runtime = new WorktreeRuntime({ worktreeRoot: wtRoot });
    const wt = await runtime.prepare(project, "run-subdir-diff", false);

    // workPath points inside the worktree's `src` subdirectory
    expect(wt.workPath.endsWith(`${sep}src`)).toBe(true);

    // Modify tracked file in subdir, rename tracked file in subdir, add untracked file in subdir, and edit root file
    await writeFile(join(wt.workPath, "app.ts"), "export const v = 2;\nexport const extra = 3;\n", "utf8");
    gitSync(wt.workPath, ["mv", "old.ts", "renamed.ts"]);
    await writeFile(join(wt.workPath, "helper.ts"), "export function help() { return 42; }\n", "utf8");
    await writeFile(join(dirname(wt.workPath), "README.md"), "# Demo\nline 2\nroot change\n", "utf8");

    const diff = await runtime.readDiff(project, wt, 512 * 1024, "run-subdir-diff");
    const byPath = new Map(diff.files.map((f) => [f.path, f]));

    expect(byPath.get("src/app.ts")).toMatchObject({ status: "modified", additions: 2, deletions: 1 });
    expect(byPath.get("src/renamed.ts")).toMatchObject({ status: "renamed", oldPath: "src/old.ts" });
    expect(byPath.get("src/helper.ts")).toMatchObject({ status: "untracked", additions: 1, deletions: 0 });
    expect(byPath.get("README.md")).toMatchObject({ status: "modified", additions: 1, deletions: 0 });

    // Every file must have its actual unified diff patch (not empty due to mismatched subdirectory pathspec!)
    expect(diff.patches["src/app.ts"]).toContain("+export const v = 2;");
    expect(diff.patches["src/helper.ts"]).toContain("+export function help() { return 42; }");
    expect(diff.patches["README.md"]).toContain("+root change");

    await runtime.cleanWorktree(project, wt, true);
  });
});

describe("WorktreeRuntime (SSH)", () => {
  it("prepares remote SSH worktree, reads diff, commits, pushes, merges, and cleans via argv", async () => {
    const calls: Array<readonly string[]> = [];
    const run = vi.fn<RemoteCommandRunner["run"]>(async (_host, argv) => {
      calls.push(argv);
      const key = argv.join(" ");

      if (key === "git -C /srv/my app rev-parse --show-toplevel") {
        return { stdout: "/srv/my app\n", stderr: "", exitCode: 0 };
      }
      if (key === "git -C /srv/my app rev-parse --verify main^{commit}") {
        return { stdout: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111\n", stderr: "", exitCode: 0 };
      }
      if (argv[0] === "sh" && argv[2]?.includes(".moshi/autopilot-worktrees")) {
        return { stdout: "/home/ubuntu/.moshi/autopilot-worktrees", stderr: "", exitCode: 0 };
      }
      if (argv[0] === "sh" && argv[2]?.startsWith("test -e")) {
        return { stdout: "", stderr: "", exitCode: 1 };
      }
      if (argv[0] === "sh" && argv[2]?.includes("ln -s")) {
        return { stdout: "OK", stderr: "", exitCode: 0 };
      }
      if (argv[0] === "sh" && argv[2]?.includes('if [ -f "$1" ]')) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (argv[0] === "git" && argv[3] === "ls-files") {
        return { stdout: ".env\0", stderr: "", exitCode: 0 };
      }
      if (argv[0] === "git" && argv[3] === "check-ignore") {
        return { stdout: ".env\0", stderr: "", exitCode: 0 };
      }
      if (argv[0] === "sh" && argv[2]?.includes("cp -p")) {
        return { stdout: "OK", stderr: "", exitCode: 0 };
      }
      if (argv[0] === "git" && argv[3] === "diff" && argv[4] === "--name-status") {
        return { stdout: "M\0src/main.ts\0R100\0a.ts\0b.ts\0", stderr: "", exitCode: 0 };
      }
      if (argv[0] === "git" && argv[3] === "diff" && argv[4] === "--numstat") {
        return { stdout: ["4\t2\tsrc/main.ts", "1\t0\t", "a.ts", "b.ts", ""].join("\0"), stderr: "", exitCode: 0 };
      }
      if (argv[0] === "git" && argv[3] === "status" && argv.includes("-z")) {
        return { stdout: "?? new file.ts\0", stderr: "", exitCode: 0 };
      }
      if (argv[0] === "git" && argv[3] === "diff" && argv[4] === "-M") {
        return { stdout: "@@ -1 +1 @@\n-old\n+new\n", stderr: "", exitCode: 0 };
      }
      if (argv[0] === "sh" && argv[2]?.includes("diff --no-index")) {
        return { stdout: "+++ b/new file.ts\n@@ -0,0 +1 @@\n+export const ok = true;\n", stderr: "", exitCode: 0 };
      }
      if (argv[0] === "git" && argv[3] === "status" && argv[4] === "--porcelain") {
        // Return dirty for commit check, clean for merge/clean checks based on call count
        const statusCalls = calls.filter((c) => c[0] === "git" && c[3] === "status" && !c.includes("-z")).length;
        return { stdout: statusCalls === 1 ? " M src/main.ts\n" : "", stderr: "", exitCode: 0 };
      }
      if (argv[0] === "git" && argv[3] === "config" && argv[4] === "user.email") {
        return { stdout: "ubuntu@remote\n", stderr: "", exitCode: 0 };
      }
      if (argv[0] === "git" && argv[3] === "rev-parse" && argv[4] === "HEAD") {
        return { stdout: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222\n", stderr: "", exitCode: 0 };
      }
      if (argv[0] === "git" && argv[3] === "rev-parse" && argv[4] === "--abbrev-ref") {
        return { stdout: "main\n", stderr: "", exitCode: 0 };
      }
      if (argv[0] === "git" && argv[3] === "rev-list" && argv[4] === "--count") {
        return { stdout: "0\n", stderr: "", exitCode: 0 };
      }
      if (argv[0] === "git" && argv[3] === "rev-parse" && argv[4] === "--show-toplevel") {
        return { stdout: `${argv[2]}\n`, stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const project = makeProject({
      id: "proj-ssh",
      location: { kind: "ssh", hostId: "host-gpu" },
      path: "/srv/my app",
      baseBranch: "main",
      symlinks: ["node_modules", "../bad"],
      copyIgnored: [".env"],
      setupCommands: ["npm ci --offline"],
    });

    const runtime = new WorktreeRuntime({
      worktreeRoot: "/unused-local",
      resolveHost: (id) => (id === "host-gpu" ? remoteHost : undefined),
      ssh: { run },
    });

    const sshShortId = shortRunId("run-ssh12345");
    const wt: RunWorktreeInfo = await runtime.prepare(project, "run-ssh12345", false);
    expect(wt.mode).toBe("worktree");
    expect(wt.branch).toBe(`moshi/ap-${sshShortId}`);
    expect(wt.workPath).toBe(`/home/ubuntu/.moshi/autopilot-worktrees/my_app-${sshShortId}`);
    expect(wt.symlinked).toEqual(["node_modules"]);
    expect(wt.copiedIgnored).toBe(1);

    const diff = await runtime.readDiff(project, wt, 1024 * 64, "run-ssh12345");
    expect(diff.files).toEqual([
      { path: "src/main.ts", status: "modified", additions: 4, deletions: 2 },
      { path: "b.ts", status: "renamed", oldPath: "a.ts", additions: 1, deletions: 0 },
      { path: "new file.ts", status: "untracked", additions: 1, deletions: 0 },
    ]);
    expect(diff.patches["new file.ts"]).toContain("+export const ok = true;");

    const committed = await runtime.commit(project, wt, "fix: remote patch");
    expect(committed.commitSha).toBe("bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222");

    const pushed = await runtime.pushBranch(project, wt);
    expect(pushed.branch).toBe(`moshi/ap-${sshShortId}`);

    const merged = await runtime.mergeToBase(project, wt, "main");
    expect(merged.commitSha).toBe("bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222");

    // Verify hasUncommittedChanges over SSH runs git status --porcelain --untracked-files=all
    expect(await runtime.hasUncommittedChanges(project, wt)).toBe(false);
    expect(
      calls.some(
        (argv) =>
          argv[0] === "git" &&
          argv[3] === "status" &&
          argv[4] === "--porcelain" &&
          argv[5] === "--untracked-files=all",
      ),
    ).toBe(true);

    await expect(runtime.cleanWorktree(project, wt, false)).rejects.toThrow();
    expect(discards).toEqual([[remoteHost, { repo: wt.repoPath, path: wt.workPath, force: false }]]);
  });

  it("rolls back a remote setup failure through the same Git ownership checks", async () => {
    const repo = realpathSync(await initGitRepo());
    const root = realpathSync(await makeTempDir("moshi-wt-ssh-root-"));
    const run: RemoteCommandRunner["run"] = async (_host, [file, ...args], options) => {
      // Exercise Git on disk while substituting the SSH transport.
      return new Promise((resolve, reject) => {
        const child = execFile(file, args, (error, stdout, stderr) => {
          if (error && typeof error.code !== "number") reject(error);
          else resolve({ stdout, stderr, exitCode: typeof error?.code === "number" ? error.code : 0 });
        });
        child.stdin?.end(options?.stdin);
      });
    };
    const runtime = new WorktreeRuntime({
      worktreeRoot: root,
      remoteWorktreeRoot: root,
      resolveHost: () => remoteHost,
      ssh: { run },
    });
    const project = makeProject({
      path: repo,
      location: { kind: "ssh", hostId: remoteHost.id },
      setupCommands: ["echo incomplete > partial; exit 3"],
    });

    await expect(runtime.prepare(project, "ssh-setup-failure", false))
      .rejects.toThrow(/Remote setup command failed.*worktree rollback: removed/u);
    expect(gitSync(repo, ["branch", "--list", "moshi/*"])).toBe("");
    expect(gitSync(repo, ["worktree", "list", "--porcelain"])).not.toContain(root);
  });

  it("throws clear error when SSH host is unresolved", async () => {
    const project = makeProject({
      location: { kind: "ssh", hostId: "missing-host" },
      path: "/srv/app",
    });
    const runtime = new WorktreeRuntime({
      worktreeRoot: "/tmp/wt",
      resolveHost: () => undefined,
      ssh: { run: vi.fn() },
    });

    await expect(runtime.prepare(project, "run-1", false)).rejects.toThrow(/missing-host/i);
  });
});
