import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyWorktreeIncludes, createWorktree, ensureConversationWorktree, orphanWorktrees, removeCleanWorktree } from "../../../src/main/executions/Worktrees";
import { gitDiscards } from "../../../src/main/worktrees/worktree-guard-fixture";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initRepo(repo: string, subdir: string, contents = "initial contents\n"): string {
  mkdirSync(join(repo, subdir), { recursive: true });
  git(repo, "init", "-q", "-b", "main", "--template=");
  git(repo, "config", "user.name", "Moshi test");
  git(repo, "config", "user.email", "moshi-test@example.invalid");
  writeFileSync(join(repo, subdir, "seed.txt"), contents);
  git(repo, "add", "--all");
  const head = git(repo, "commit-tree", git(repo, "write-tree"), "-m", "initial commit");
  git(repo, "update-ref", "HEAD", head);
  return head;
}

function fixture() {
  const scratch = mkdtempSync(join(tmpdir(), "moshi-l1-worktree-"));
  dirs.push(scratch);
  const dir = realpathSync(scratch);
  const repo = join(dir, "项目 repo");
  const root = join(dir, "独立 worktrees");
  const subdir = "源 code";

  // Ignore the user's Git configuration and any repo selection inherited from the test runner.
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GIT_NAMESPACE"]) {
    vi.stubEnv(key, undefined);
  }
  vi.stubEnv("GIT_CEILING_DIRECTORIES", dir);
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(dir, "empty-git-config"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("LC_ALL", "C");

  return { dir, repo, root, subdir, head: initRepo(repo, subdir) };
}

const conversationId = "chat-11223344-test";
const branch = "moshi/11223344";
const executionId = "exec-11223344-test";
const cannotUseWorktree = "不在 git 仓库里，不能使用独立 worktree";

describe("worktree setup fails explicitly", () => {
  it.each(["plain directory", "broken .git pointer"])("rejects a %s before creating anything", async (fault) => {
    const { dir, repo, root, head } = fixture();
    const bad = join(dir, "unusable project");
    mkdirSync(bad);
    if (fault === "broken .git pointer") writeFileSync(join(bad, ".git"), `gitdir: ${join(dir, "missing-git-dir")}\n`);

    await expect(createWorktree(bad, executionId, root)).rejects.toThrow(cannotUseWorktree);
    await expect(ensureConversationWorktree(bad, conversationId, root)).rejects.toThrow(cannotUseWorktree);
    expect(existsSync(root)).toBe(false);
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  });

  it("refuses to start a worktree when HEAD references a missing object", async () => {
    const { repo, root, head } = fixture();
    const missing = "1".repeat(head.length);
    writeFileSync(join(repo, ".git", "refs", "heads", "main"), `${missing}\n`);

    await expect(createWorktree(repo, executionId, root)).rejects.toThrow(/invalid reference|not a valid object|not a valid branch point|bad object|not a commit/u);
    await expect(ensureConversationWorktree(repo, conversationId, root)).rejects.toThrow(/invalid reference|not a valid object|not a valid branch point|bad object|not a commit/u);
    expect(readdirSync(root)).toEqual([]);
    expect(git(repo, "rev-parse", "HEAD")).toBe(missing);
    expect(git(repo, "for-each-ref", "--format=%(refname)", "refs/heads/moshi")).toBe("");
  });

  it.each(["missing", "not executable"])("fails closed when Git on PATH is %s", async (fault) => {
    const { dir, repo, root, head } = fixture();
    const bin = join(dir, "faulty-bin");
    mkdirSync(bin);
    if (fault === "not executable") writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    const pathBefore = process.env.PATH;
    vi.stubEnv("PATH", bin);
    try {
      await expect(createWorktree(repo, executionId, root)).rejects.toThrow(cannotUseWorktree);
      await expect(ensureConversationWorktree(repo, conversationId, root)).rejects.toThrow(cannotUseWorktree);
      expect(existsSync(root)).toBe(false);
    } finally {
      vi.stubEnv("PATH", pathBefore);
    }
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo, "status", "--porcelain")).toBe("");
  });
});

describe("worktree paths and includes", () => {
  it("keeps the requested subdirectory through paths with spaces, Unicode and symlinks", async () => {
    const { dir, repo, root, subdir, head } = fixture();
    const alias = join(dir, "别名 checkout");
    symlinkSync(repo, alias, "dir");

    const created = await createWorktree(join(alias, subdir), executionId, root);
    expect(created).toMatchObject({ repo, branch, base: head, cwd: join(created.path, subdir) });
    expect(readFileSync(join(created.cwd, "seed.txt"), "utf8")).toBe("initial contents\n");
    expect(git(created.cwd, "rev-parse", "--show-toplevel")).toBe(realpathSync(created.path));
    expect(git(repo, "branch", "--show-current")).toBe("main");
  });

  it.skipIf(process.platform !== "darwin" || !realpathSync(tmpdir()).startsWith("/private/var/"))(
    "preserves nested cwd and discovers the worktree through macOS /var and /private/var aliases",
    async () => {
      const { dir, repo, root, subdir } = fixture();
      const varAlias = dir.replace(/^\/private/u, "");
      expect(realpathSync(varAlias)).toBe(dir);
      const aliasedRoot = join(varAlias, basename(root));
      const created = await ensureConversationWorktree(join(varAlias, basename(repo), subdir), conversationId, aliasedRoot);
      expect(created.repo).toBe(repo);
      expect(created.cwd).toBe(join(created.path, subdir));
      expect(realpathSync(created.path)).toBe(join(root, basename(created.path)));
      expect(await orphanWorktrees(aliasedRoot, new Set())).toEqual([{ path: created.path, repo, branch, dirty: false }]);
    },
  );

  it("ignores .worktreeinclude traversal and absolute patterns while copying an ignored local file", async () => {
    const { dir, repo, root } = fixture();
    const outside = join(dir, "outside.txt");
    writeFileSync(outside, "outside both worktrees\n");
    writeFileSync(join(repo, ".gitignore"), "local.env\n");
    writeFileSync(join(repo, "local.env"), "TEST_VALUE=fixture\n");
    const created = await createWorktree(repo, executionId, root);
    writeFileSync(join(repo, ".worktreeinclude"), `../outside.txt\n${outside}\nlocal.env\n`);

    expect(await copyWorktreeIncludes(repo, created.path)).toBe(1);
    expect(readFileSync(join(created.path, "local.env"), "utf8")).toBe("TEST_VALUE=fixture\n");
    expect(existsSync(join(created.path, "outside.txt"))).toBe(false);
    expect(existsSync(join(root, "outside.txt"))).toBe(false);
    expect(readFileSync(outside, "utf8")).toBe("outside both worktrees\n");
  });
});

describe("worktree removal and branch collisions", () => {
  it.each(["modified", "staged", "untracked"])("refuses to remove a worktree with %s changes", async (kind) => {
    const { repo, root, subdir } = fixture();
    const created = await createWorktree(repo, executionId, root);
    const changed = kind === "untracked" ? "new.txt" : join(subdir, "seed.txt");
    writeFileSync(join(created.path, changed), "unsaved in git\n");
    if (kind === "staged") git(created.path, "add", changed);
    const before = git(created.path, "status", "--porcelain", "--untracked-files=all");

    await expect(removeCleanWorktree(created.path)).rejects.toThrow("有未提交的改动");
    expect(readFileSync(join(created.path, changed), "utf8")).toBe("unsaved in git\n");
    expect(git(created.path, "status", "--porcelain", "--untracked-files=all")).toBe(before);
    expect(git(repo, "worktree", "list", "--porcelain")).toContain(`worktree ${created.path}\n`);
  });

  it("rejects a second execution with the same shortened branch and preserves the first worktree", async () => {
    const { repo, root, head } = fixture();
    const first = await createWorktree(repo, executionId, root);
    const saved = join(first.path, "keep.txt");
    writeFileSync(saved, "first execution\n");

    await expect(createWorktree(repo, "exec-11223344-other", root)).rejects.toThrow(/already exists/u);
    expect(git(repo, "rev-parse", branch)).toBe(head);
    expect(readdirSync(root)).toEqual([basename(first.path)]);
    expect(readFileSync(saved, "utf8")).toBe("first execution\n");
  });

  it("rejects a conversation destination already occupied by a different branch", async () => {
    const { repo, root, head } = fixture();
    const occupied = join(root, `${basename(repo)}-11223344`);
    mkdirSync(root);
    git(repo, "worktree", "add", "-qb", "other-branch", occupied);

    await expect(ensureConversationWorktree(repo, conversationId, root)).rejects.toThrow("已存在但不是这个对话的 worktree");
    expect(git(occupied, "branch", "--show-current")).toBe("other-branch");
    expect(git(occupied, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo, "for-each-ref", "--format=%(refname)", "refs/heads/moshi")).toBe("");
  });

  it("refuses to reattach a branch already checked out at another worktree path", async () => {
    const { dir, repo, root, subdir, head } = fixture();
    const existing = join(dir, "other worktree");
    git(repo, "worktree", "add", "-qb", branch, existing);
    const before = git(repo, "worktree", "list", "--porcelain");

    await expect(ensureConversationWorktree(repo, conversationId, root, undefined, undefined, { language: "en" }))
      .rejects.toThrow(`Branch ${branch} is in use by a worktree outside the workspace (${existing}).`);
    expect(existsSync(root)).toBe(false);
    expect(git(existing, "branch", "--show-current")).toBe(branch);
    expect(git(existing, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(existing, subdir, "seed.txt"), "utf8")).toBe("initial contents\n");
    expect(git(repo, "worktree", "list", "--porcelain")).toBe(before);
  });

  // Two repositories with the same folder name share a destination name under the worktree root;
  // each must get (and keep getting) a worktree of its own repository.
  it("keeps conversation worktrees isolated across two repositories with the same name", async () => {
    gitDiscards();
    const { dir, repo, root, subdir } = fixture();
    const otherRepo = join(dir, "another project", basename(repo));
    initRepo(otherRepo, subdir, "different repository\n");
    const commonOf = (path: string) => realpathSync(git(path, "rev-parse", "--path-format=absolute", "--git-common-dir"));

    const first = await ensureConversationWorktree(repo, conversationId, root);
    const second = await ensureConversationWorktree(otherRepo, conversationId, root);
    expect(first).toMatchObject({ repo, branch, created: true });
    expect(second).toMatchObject({ repo: otherRepo, branch, created: true });
    expect(second.path).not.toBe(first.path);
    expect(basename(second.path)).toMatch(new RegExp(`^${basename(repo)}-[0-9a-f]{8}-11223344$`, "u"));
    expect(commonOf(first.path)).toBe(commonOf(repo));
    expect(commonOf(second.path)).toBe(commonOf(otherRepo));
    expect(readFileSync(join(first.path, subdir, "seed.txt"), "utf8")).toBe("initial contents\n");
    expect(readFileSync(join(second.path, subdir, "seed.txt"), "utf8")).toBe("different repository\n");

    // Work in one never shows up in the other, and each repository's reuse finds its own worktree.
    writeFileSync(join(second.path, "only-in-other.txt"), "other\n");
    expect(existsSync(join(first.path, "only-in-other.txt"))).toBe(false);
    expect(await ensureConversationWorktree(repo, conversationId, root)).toMatchObject({ path: first.path, repo, created: false });
    expect(await ensureConversationWorktree(otherRepo, conversationId, root)).toMatchObject({ path: second.path, repo: otherRepo, created: false });
    expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(second.path);
    expect(git(otherRepo, "worktree", "list", "--porcelain")).not.toContain(`worktree ${first.path}\n`);
    expect(git(repo, "branch", "--show-current")).toBe("main");
    expect(git(otherRepo, "branch", "--show-current")).toBe("main");

    await removeCleanWorktree(first.path);
    expect(existsSync(first.path)).toBe(false);
    expect(await ensureConversationWorktree(otherRepo, conversationId, root)).toMatchObject({ path: second.path, repo: otherRepo, created: false });
    expect(readFileSync(join(second.path, "only-in-other.txt"), "utf8")).toBe("other\n");
    expect(existsSync(first.path)).toBe(false);
  });

  it("gives a same-named repository its own execution worktree instead of failing on the taken folder", async () => {
    const { dir, repo, root, subdir } = fixture();
    const otherRepo = join(dir, "another project", basename(repo));
    initRepo(otherRepo, subdir, "different repository\n");

    const first = await createWorktree(repo, executionId, root);
    const second = await createWorktree(otherRepo, executionId, root);
    expect(second.path).not.toBe(first.path);
    expect(second.repo).toBe(otherRepo);
    expect(readFileSync(join(second.path, subdir, "seed.txt"), "utf8")).toBe("different repository\n");
    expect(readFileSync(join(first.path, subdir, "seed.txt"), "utf8")).toBe("initial contents\n");
  });

  it("reuses main's six-digit hashed layout even when the plain destination is free", async () => {
    const { repo, root, subdir } = fixture();
    const created = await ensureConversationWorktree(repo, conversationId, root);
    const common = realpathSync(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"));
    const hash = createHash("sha256").update(common).digest("hex").slice(0, 6);
    const legacy = join(root, `${basename(repo)}-${hash}-11223344`);
    git(repo, "worktree", "move", created.path, legacy);
    expect(await ensureConversationWorktree(join(repo, subdir), conversationId, root)).toMatchObject({
      path: legacy, cwd: join(legacy, subdir), branch, created: false,
    });
    expect(existsSync(created.path)).toBe(false);
  });

  it("reuses a conversation worktree and reattaches its branch after clean removal", async () => {
    gitDiscards();
    const { repo, root } = fixture();
    const created = await ensureConversationWorktree(repo, conversationId, root);
    expect(created).toMatchObject({ branch, created: true });
    writeFileSync(join(created.path, "result.txt"), "saved on the conversation branch\n");
    git(created.path, "add", "result.txt");
    const commit = git(created.path, "commit-tree", git(created.path, "write-tree"),
      "-p", git(created.path, "rev-parse", "HEAD"), "-m", "save conversation work");
    git(created.path, "update-ref", "HEAD", commit);

    expect(await ensureConversationWorktree(repo, conversationId, root)).toMatchObject({ path: created.path, branch, created: false });
    await removeCleanWorktree(created.path);
    expect(existsSync(created.path)).toBe(false);
    expect(git(repo, "rev-parse", branch)).toBe(commit);
    expect(await ensureConversationWorktree(repo, conversationId, root)).toMatchObject({ path: created.path, branch, created: true });
    expect(readFileSync(join(created.path, "result.txt"), "utf8")).toBe("saved on the conversation branch\n");
  });
});
