import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitDiscards } from "../worktrees/worktree-guard-fixture";
import {
  claimConversationWorktree, commitAttempt, copyWorktreeIncludes, createWorktree, ensureConversationWorktree, isGitRepository,
  orphanWorktrees, removeCleanWorktree, reuseWorktree, worktreeDiff, WorktreeOwnershipError, worktreeSummary,
} from "./Worktrees";

const dirs: string[] = [];
beforeEach(() => { gitDiscards(); });
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
}

function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "moshi-worktrees-")));
  dirs.push(dir);
  return dir;
}

function snapshot(dir: string, message: string, parent?: string): string {
  git(dir, "add", "-A");
  const tree = git(dir, "write-tree");
  const head = git(dir, "commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message);
  git(dir, "update-ref", "HEAD", head);
  return head;
}

function repo(dir = temp(), content = "a\n"): string {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main", "--template=");
  writeFileSync(join(dir, "a.txt"), content);
  snapshot(dir, "init");
  return dir;
}

describe("commitAttempt", () => {
  it("commits an attempt's changes in its own worktree", async () => {
    const root = repo();
    const path = join(root, "..", `${basename(root)}-wt`);
    dirs.push(path);
    git(root, "worktree", "add", "-q", "-b", "moshi/attempt", path);
    writeFileSync(join(path, "b.txt"), "b\n");
    const commit = await commitAttempt({ path, repo: root, branch: "moshi/attempt", base: git(root, "rev-parse", "HEAD"), scope: "conversation" } as never, "Moshi：甲 的尝试");
    expect(commit).toBe(git(path, "rev-parse", "HEAD"));
    expect(git(root, "log", "--oneline", "main")).not.toContain("甲");
  });

  it("refuses a folder that is no longer a worktree instead of committing in the repository around it", async () => {
    const root = repo();
    const path = join(root, "leftover");
    mkdirSync(path);
    writeFileSync(join(path, "stray.txt"), "x\n");
    const before = git(root, "rev-parse", "HEAD");
    await expect(commitAttempt({ path, repo: root, branch: "moshi/attempt", base: before, scope: "conversation" } as never, "Moshi：乙 的尝试")).rejects.toThrow("不是这份尝试的 worktree");
    expect(git(root, "rev-parse", "HEAD")).toBe(before);
    expect(git(root, "status", "--porcelain")).toContain("leftover/");
  });
});

describe("ensureConversationWorktree", () => {
  it("isolates worktrees for two different repositories that share the same directory basename", { timeout: 20_000 }, async () => {
    const worktreeRoot = temp();
    const repoA = repo(join(temp(), "shared-name"), "repo-a\n");
    const repoB = repo(join(temp(), "shared-name"), "repo-b\n");

    const wtA = await ensureConversationWorktree(repoA, "conv-12345678", worktreeRoot);
    const wtB = await ensureConversationWorktree(repoB, "conv-12345678", worktreeRoot);
    expect(wtA.path).not.toBe(wtB.path);
    expect(wtA.created).toBe(true);
    expect(wtB.created).toBe(true);
    expect(git(wtA.path, "show", "HEAD:a.txt")).toBe("repo-a");
    expect(git(wtB.path, "show", "HEAD:a.txt")).toBe("repo-b");

    // Reusing each repository returns its own worktree without cross-contamination.
    const wtAReused = await ensureConversationWorktree(repoA, "conv-12345678", worktreeRoot);
    const wtBReused = await ensureConversationWorktree(repoB, "conv-12345678", worktreeRoot);
    expect(wtAReused).toMatchObject({ path: wtA.path, created: false });
    expect(wtBReused).toMatchObject({ path: wtB.path, created: false });
  });

  it("reopens a removed attempt from its existing branch and preserves its own edits", async () => {
    const checkout = repo();
    const root = temp();
    const conversation = "group-12345678";
    const bot = "bot-abcdef12";
    const attempt = await ensureConversationWorktree(checkout, conversation, root, bot, "attempt-x12345");
    const member = await ensureConversationWorktree(checkout, conversation, root, bot);
    expect(attempt.branch).toBe("moshi/12345678-abcdef12-ax12345");
    expect(member.branch).toBe("moshi/12345678-abcdef12");
    expect(attempt.path).not.toBe(member.path);

    writeFileSync(join(attempt.path, "a.txt"), "attempt result\n");
    const head = snapshot(attempt.path, "attempt result", attempt.base);
    await removeCleanWorktree(attempt.path);
    expect(existsSync(attempt.path)).toBe(false);
    expect(git(checkout, "rev-parse", attempt.branch)).toBe(head);

    const reopened = await ensureConversationWorktree(checkout, conversation, root, bot, "attempt-x12345");
    expect(reopened).toMatchObject({ path: attempt.path, branch: attempt.branch, created: true });
    expect(readFileSync(join(reopened.path, "a.txt"), "utf8")).toBe("attempt result\n");
    expect(readFileSync(join(member.path, "a.txt"), "utf8")).toBe("a\n");
    expect(readFileSync(join(checkout, "a.txt"), "utf8")).toBe("a\n");
  });

  it("does not take over an occupied plain directory or an unrelated branch", async () => {
    const checkout = repo();
    const root = temp();
    const path = join(root, `${basename(checkout)}-12345678`);
    mkdirSync(path);
    writeFileSync(join(path, "notes.txt"), "keep me");
    await expect(ensureConversationWorktree(checkout, "group-12345678", root))
      .rejects.toThrow(`${path} 已存在但不是这个对话的 worktree（当前分支 未知）`);
    expect(readFileSync(join(path, "notes.txt"), "utf8")).toBe("keep me");

    rmSync(path, { recursive: true });
    git(checkout, "worktree", "add", "-q", "-b", "other", path);
    await expect(ensureConversationWorktree(checkout, "group-12345678", root))
      .rejects.toThrow("当前分支 refs/heads/other");
    expect(git(path, "branch", "--show-current")).toBe("other");
  });

  it("recognizes a registered legacy hashed directory even when the plain name is free", async () => {
    const checkout = repo();
    const root = temp();
    const hash = createHash("sha256").update(realpathSync(join(checkout, ".git"))).digest("hex").slice(0, 6);
    const path = join(root, `${basename(checkout)}-${hash}-12345678`);
    git(checkout, "worktree", "add", "-q", "-b", "moshi/12345678", path);
    await expect(ensureConversationWorktree(checkout, "group-12345678", root))
      .resolves.toMatchObject({ path, created: false, included: 0 });
  });

  it("reuses a conversation's own linked worktree (root or subdir, even with spaces) and preserves savedBase", async () => {
    const checkout = repo();
    const sub = join(checkout, "packages", "app");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "index.ts"), "export const v = 1;\n");
    const initialBase = snapshot(checkout, "add app", git(checkout, "rev-parse", "HEAD"));

    const spacedRoot = join(temp(), "Application Support", "moshi-hub", "worktrees");
    mkdirSync(spacedRoot, { recursive: true });
    const first = await ensureConversationWorktree(checkout, "chat-e8db9c64", spacedRoot);
    expect(first.created).toBe(true);
    expect(first.base).toBe(initialBase);

    // Advance the worktree branch so HEAD differs from initialBase.
    writeFileSync(join(first.path, "packages", "app", "index.ts"), "export const v = 2;\n");
    snapshot(first.path, "worktree commit", first.base);

    // Configuring the conversation workspace directly to the worktree root or its subdir reuses it cleanly.
    const fromRoot = await ensureConversationWorktree(first.path, "chat-e8db9c64", spacedRoot, undefined, undefined, { savedBase: initialBase });
    expect(resolve(fromRoot.path)).toBe(resolve(first.path));
    expect(resolve(fromRoot.cwd)).toBe(resolve(first.path));
    expect(fromRoot).toMatchObject({ branch: "moshi/e8db9c64", base: initialBase, created: false, included: 0 });

    const worktreeSub = join(first.path, "packages", "app");
    const fromSub = await ensureConversationWorktree(worktreeSub, "chat-e8db9c64", spacedRoot, undefined, undefined, { savedBase: initialBase });
    expect(resolve(fromSub.path)).toBe(resolve(first.path));
    expect(resolve(fromSub.cwd)).toBe(resolve(worktreeSub));
    expect(fromSub).toMatchObject({ branch: "moshi/e8db9c64", base: initialBase, created: false, included: 0 });

    // Even when the source has a subdir missing or replaced by a regular file in the worktree, reuse falls back to the worktree root.
    const missingSub = join(checkout, "only-in-main");
    mkdirSync(missingSub, { recursive: true });
    const fromMissingSub = await ensureConversationWorktree(missingSub, "chat-e8db9c64", spacedRoot);
    expect(resolve(fromMissingSub.path)).toBe(resolve(first.path));
    expect(resolve(fromMissingSub.cwd)).toBe(resolve(first.path));
    expect(fromMissingSub.created).toBe(false);
    const reusedMissing = await reuseWorktree(missingSub, first.path, "moshi/e8db9c64");
    expect(reusedMissing && { repo: resolve(reusedMissing.repo), cwd: resolve(reusedMissing.cwd) }).toEqual({ repo: resolve(checkout), cwd: resolve(first.path) });

    // Regular file at the mapped subpath inside the worktree must not break `git -C`.
    writeFileSync(join(first.path, "only-in-main"), "regular file, not directory\n");
    const fromFileSub = await ensureConversationWorktree(missingSub, "chat-e8db9c64", spacedRoot);
    expect(resolve(fromFileSub.cwd)).toBe(resolve(first.path));
    const reusedFileSub = await reuseWorktree(missingSub, first.path, "moshi/e8db9c64");
    expect(reusedFileSub && resolve(reusedFileSub.cwd)).toBe(resolve(first.path));
  });

  it("scopes external worktree reuse to explicit workspace or preferredPath, and refuses takeover, main checkout, locked-missing, or stale registrations", async () => {
    const checkout = repo();
    const currentRoot = temp();
    const externalParent = join(temp(), "Legacy Support", "worktrees");
    mkdirSync(externalParent, { recursive: true });
    const externalWt = join(externalParent, "custom name-e8db9c64");
    git(checkout, "worktree", "add", "-q", "-b", "moshi/e8db9c64", externalWt);

    // From the main checkout without preferredPath, an external worktree outside root is not silently taken over.
    await expect(ensureConversationWorktree(checkout, "chat-e8db9c64", currentRoot))
      .rejects.toThrow(`分支 moshi/e8db9c64 已被工作区外的 worktree 占用（${externalWt}），Moshi 不会自动接管`);

    // Explicit workspace selection (cwd inside externalWt) or saved preferredPath reuses it.
    const fromSelf = await ensureConversationWorktree(externalWt, "chat-e8db9c64", currentRoot);
    expect(resolve(fromSelf.path)).toBe(resolve(externalWt));
    expect(fromSelf.created).toBe(false);
    const fromPreferred = await ensureConversationWorktree(checkout, "chat-e8db9c64", currentRoot, undefined, undefined, { preferredPath: externalWt });
    expect(resolve(fromPreferred.path)).toBe(resolve(externalWt));
    expect(fromPreferred.created).toBe(false);

    // Locked & missing worktree registration reports unlock guidance instead of ineffective prune.
    git(checkout, "worktree", "lock", externalWt);
    rmSync(externalWt, { recursive: true, force: true });
    await expect(ensureConversationWorktree(checkout, "chat-e8db9c64", currentRoot))
      .rejects.toThrow("git worktree unlock");

    // Offline locked worktree leaving an empty mountpoint directory still reports unlock guidance instead of creating a duplicate.
    mkdirSync(externalWt, { recursive: true });
    await expect(ensureConversationWorktree(checkout, "chat-e8db9c64", currentRoot))
      .rejects.toThrow("git worktree unlock");
    rmSync(externalWt, { recursive: true, force: true });

    // Unlocked & missing registration reports prune guidance.
    git(checkout, "worktree", "unlock", externalWt);
    await expect(ensureConversationWorktree(checkout, "chat-e8db9c64", currentRoot))
      .rejects.toThrow("git worktree prune");

    // Prune and check out the conversation branch in the main checkout: never hijack main checkout,
    // even if a forced linked worktree also points at the same branch.
    git(checkout, "worktree", "prune");
    git(checkout, "checkout", "-q", "moshi/e8db9c64");
    await expect(ensureConversationWorktree(checkout, "chat-e8db9c64", currentRoot))
      .rejects.toThrow(`分支 moshi/e8db9c64 已在主仓库目录 ${checkout} 检出`);

    const forcedLinked = join(currentRoot, `${basename(checkout)}-e8db9c64`);
    git(checkout, "worktree", "add", "--force", "-q", forcedLinked, "moshi/e8db9c64");
    await expect(reuseWorktree(checkout, forcedLinked, "moshi/e8db9c64")).resolves.toBeUndefined();
    await expect(ensureConversationWorktree(checkout, "chat-e8db9c64", currentRoot))
      .rejects.toThrow(`分支 moshi/e8db9c64 已在主仓库目录 ${checkout} 检出`);
  });

  it("protects worktrees referenced by a subdirectory path in orphanWorktrees", async () => {
    const checkout = repo();
    const sub = join(checkout, "packages", "web");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "index.ts"), "export {};\n");
    snapshot(checkout, "add web", git(checkout, "rev-parse", "HEAD"));
    const root = temp();
    const used = await createWorktree(checkout, "exec-usedsub1", root);
    const free = await createWorktree(checkout, "exec-freesub1", root);
    const orphans = await orphanWorktrees(root, new Set([join(used.path, "packages", "web")]));
    expect(orphans.map((entry) => entry.path)).toEqual([free.path]);
  });
});

describe("conversation worktree leases", () => {
  it("keeps the same proof across a branch switch, a real rebase and detached HEAD", async () => {
    const checkout = repo();
    const root = temp();
    const conversationId = "chat-92410527";
    const first = await ensureConversationWorktree(checkout, conversationId, root);
    const { path, branch, leaseNonce, gitAdminDir } = first;
    expect(leaseNonce).toBeTruthy();
    expect(gitAdminDir).toBe(realpathSync(git(path, "rev-parse", "--absolute-git-dir")));
    const file = join(gitAdminDir!, "moshi-lease");
    const original = readFileSync(file, "utf8");
    expect(JSON.parse(original)).toEqual({ conversationId, leaseNonce, initialBranch: branch, createdAt: expect.any(String) });
    expect(git(path, "status", "--porcelain")).toBe("");

    const checkReuse = async (actualBranch: string, base: string) => {
      const expected = { repo: checkout, cwd: path, branch: actualBranch, leaseNonce, gitAdminDir };
      await expect(reuseWorktree(checkout, path, branch, { conversationId, leaseNonce })).resolves.toEqual(expected);
      await expect(ensureConversationWorktree(checkout, conversationId, root, undefined, undefined, { savedLeaseNonce: leaseNonce }))
        .resolves.toEqual({ ...expected, path, base, created: false, included: 0 });
      expect(readFileSync(file, "utf8")).toBe(original);
    };
    const feature = "moshi/92410527-mr1485";
    git(path, "checkout", "-q", "-b", feature);
    await expect(reuseWorktree(checkout, path, branch)).resolves.toBeUndefined();
    await checkReuse(feature, first.base);

    writeFileSync(join(path, "review.txt"), "review\n");
    const before = snapshot(path, "review", first.base);
    writeFileSync(join(checkout, "upstream.txt"), "upstream\n");
    const upstream = snapshot(checkout, "upstream", first.base);
    git(path, "rebase", "-q", "main");
    expect(git(path, "rev-parse", "HEAD")).not.toBe(before);
    expect(git(path, "rev-parse", "HEAD^")).toBe(upstream);
    await checkReuse(feature, upstream);
    await expect(ensureConversationWorktree(checkout, conversationId, root, undefined, undefined, { preferredPath: path, savedBase: first.base }))
      .resolves.toMatchObject({ base: first.base, branch: feature, leaseNonce });

    git(path, "checkout", "-q", "--detach", first.base);
    await checkReuse("HEAD", first.base);
    await expect(ensureConversationWorktree(path, conversationId, root)).resolves.toMatchObject({ path, branch: "HEAD", leaseNonce });
  });

  it("rejects a replacement at the same path and branch with a missing or different nonce", async () => {
    const checkout = repo();
    const root = temp();
    const conversationId = "chat-12345678";
    const { path, branch, leaseNonce, gitAdminDir } = await ensureConversationWorktree(checkout, conversationId, root);
    git(checkout, "worktree", "remove", path);
    git(checkout, "worktree", "add", "-q", path, branch);
    expect(realpathSync(git(path, "rev-parse", "--absolute-git-dir"))).toBe(gitAdminDir);
    const file = join(gitAdminDir!, "moshi-lease");
    writeFileSync(join(path, "replacement.txt"), "do not stage\n");
    const rejectReplacement = async () => {
      await expect(reuseWorktree(checkout, path, branch, { conversationId, leaseNonce })).resolves.toBeUndefined();
      await expect(ensureConversationWorktree(checkout, conversationId, root, undefined, undefined, {
        preferredPath: path, savedLeaseNonce: leaseNonce,
      })).rejects.toMatchObject({ name: "WorktreeOwnershipError", path, canClaim: false });
      await expect(commitAttempt({ requested: true, path, branch, leaseNonce, gitAdminDir }, "unexpected"))
        .rejects.toThrow("moshi-lease");
      expect(git(path, "status", "--porcelain")).toBe("?? replacement.txt");
    };
    await rejectReplacement();
    expect(existsSync(file)).toBe(false);
    const replacement = await claimConversationWorktree(checkout, path, conversationId);
    expect(replacement.leaseNonce).not.toBe(leaseNonce);
    await rejectReplacement();
    expect(JSON.parse(readFileSync(file, "utf8")).leaseNonce).toBe(replacement.leaseNonce);
  });

  it("offers to claim only the saved legacy path and resumes it after explicit confirmation", async () => {
    const checkout = repo();
    const root = temp();
    const conversationId = "chat-92410527";
    const path = join(root, `${basename(checkout)}-92410527`);
    const branch = "moshi/92410527-mr1485";
    const expectedBranch = "moshi/92410527";
    git(checkout, "worktree", "add", "-q", "-b", branch, path);
    const gitAdminDir = realpathSync(git(path, "rev-parse", "--absolute-git-dir"));
    const file = join(gitAdminDir, "moshi-lease");
    const details = { path, currentBranch: branch, expectedBranch };
    await expect(ensureConversationWorktree(checkout, conversationId, root))
      .rejects.toMatchObject({ ...details, canClaim: false });
    const preferred = { preferredPath: path };
    const newRoot = temp();
    const blocked = ensureConversationWorktree(checkout, conversationId, newRoot, undefined, undefined, preferred);
    await expect(blocked).rejects.toBeInstanceOf(WorktreeOwnershipError);
    await expect(blocked).rejects.toMatchObject({ ...details, canClaim: true });
    expect(existsSync(file)).toBe(false);
    await expect(reuseWorktree(checkout, path, expectedBranch, { conversationId })).resolves.toBeUndefined();

    const base = git(checkout, "rev-parse", "HEAD");
    const claimed = await claimConversationWorktree(checkout, path, conversationId, { savedBase: base });
    expect(claimed).toEqual({
      path, repo: checkout, cwd: path, branch, base, gitAdminDir, leaseNonce: expect.any(String), claimedAt: expect.any(String),
    });
    const proof = readFileSync(file, "utf8");
    await expect(claimConversationWorktree(checkout, path, conversationId)).resolves.toEqual(claimed);
    await expect(ensureConversationWorktree(checkout, conversationId, newRoot, undefined, undefined, {
      ...preferred, savedLeaseNonce: claimed.leaseNonce,
    })).resolves.toMatchObject({ path, branch, created: false, leaseNonce: claimed.leaseNonce, gitAdminDir });
    await expect(reuseWorktree(checkout, path, expectedBranch, { conversationId }))
      .resolves.toMatchObject({ branch, leaseNonce: claimed.leaseNonce, gitAdminDir });
    expect(readFileSync(file, "utf8")).toBe(proof);
  });

  it("signs a registered legacy branch once and compares full conversation, bot and attempt identifiers", async () => {
    const checkout = repo();
    const root = temp();
    const path = join(root, "historical location");
    const owner = { conversationId: "group-12345678-one", botId: "bot-abcdef12-one", attempt: "one-x12345" };
    const branch = "moshi/12345678-abcdef12-ax12345";
    git(checkout, "worktree", "add", "-q", "-b", branch, path);
    const ensure = (who: typeof owner) => ensureConversationWorktree(checkout, who.conversationId, root, who.botId, who.attempt);
    const signed = await ensure(owner);
    expect(signed).toMatchObject({ path, branch, created: false, leaseNonce: expect.any(String) });
    const file = join(signed.gitAdminDir!, "moshi-lease");
    const original = readFileSync(file, "utf8");
    expect(JSON.parse(original)).toMatchObject({ ...owner, initialBranch: branch, leaseNonce: signed.leaseNonce });
    await expect(ensure(owner)).resolves.toEqual(signed);
    for (const other of [
      { ...owner, conversationId: "group-12345678-two" },
      { ...owner, botId: "bot-abcdef12-two" },
      { ...owner, attempt: "two-x12345" },
    ]) {
      await expect(reuseWorktree(checkout, path, branch, other)).resolves.toBeUndefined();
      await expect(ensure(other)).rejects.toBeInstanceOf(WorktreeOwnershipError);
      await expect(claimConversationWorktree(checkout, path, other.conversationId, other)).rejects.toThrow("属于其他");
    }
    expect(readFileSync(file, "utf8")).toBe(original);
    writeFileSync(file, "{");
    await expect(ensure(owner)).rejects.toBeInstanceOf(WorktreeOwnershipError);
    await expect(claimConversationWorktree(checkout, path, owner.conversationId, owner)).rejects.toThrow("无效");
    expect(readFileSync(file, "utf8")).toBe("{");
  });

  it("publishes only one immutable lease when two conversations claim the same worktree concurrently", async () => {
    const checkout = repo();
    const path = join(temp(), "legacy");
    git(checkout, "worktree", "add", "-q", "-b", "review", path);
    const owners = ["chat-one", "chat-two"];
    const claims = await Promise.allSettled(owners.map((id) => claimConversationWorktree(checkout, path, id)));
    expect(claims.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const gitDir = git(path, "rev-parse", "--absolute-git-dir");
    expect(readdirSync(gitDir).filter((file) => file.startsWith("moshi-lease"))).toEqual(["moshi-lease"]);
    const proof = JSON.parse(readFileSync(join(gitDir, "moshi-lease"), "utf8"));
    expect(claims[owners.indexOf(proof.conversationId)]).toMatchObject({
      status: "fulfilled", value: { leaseNonce: proof.leaseNonce },
    });
  });

  it("rejects the primary checkout, a foreign repository and a copied pointer even with a real lease", async () => {
    const checkout = repo();
    const root = temp();
    const conversationId = "chat-12345678";
    const { path, branch, leaseNonce } = await ensureConversationWorktree(checkout, conversationId, root);
    const copy = temp();
    copyFileSync(join(path, ".git"), join(copy, ".git"));
    for (const [source, target] of [[checkout, checkout], [repo(), path], [checkout, copy]]) {
      await expect(claimConversationWorktree(source, target, conversationId)).rejects.toThrow("不能认领");
      await expect(reuseWorktree(source, target, branch, { conversationId, leaseNonce })).resolves.toBeUndefined();
    }
    expect(existsSync(join(checkout, ".git", "moshi-lease"))).toBe(false);
  });

  it.each(["other", "HEAD"])("does not stage or commit an attempt after switching to %s", async (target) => {
    const checkout = repo();
    const attempt = await ensureConversationWorktree(checkout, "group-12345678", temp(), "bot-abcdef12", "attempt-x12345");
    git(attempt.path, "checkout", "-q", ...(target === "HEAD" ? ["--detach"] : ["-b", target]));
    writeFileSync(join(attempt.path, "draft.txt"), "keep unstaged\n");
    await expect(commitAttempt({ requested: true, path: attempt.path, branch: attempt.branch }, "unexpected")).rejects.toThrow("分支已切换");
    await expect(commitAttempt({ ...attempt, requested: true }, "unexpected")).rejects.toThrow("分支已切换");
    // A resumed attempt can have an up-to-date branch field while still being off its original branch.
    await expect(commitAttempt({ ...attempt, requested: true, branch: target }, "unexpected")).rejects.toThrow(attempt.branch);
    expect(git(attempt.path, "rev-parse", "HEAD")).toBe(attempt.base);
    expect(git(attempt.path, "status", "--porcelain")).toBe("?? draft.txt");
  });
});

describe("execution worktree lifecycle", () => {
  it("uses the committed subdirectory and copies only ignored files listed for the worktree", async () => {
    const checkout = repo();
    const root = temp();
    const source = join(checkout, "src");
    mkdirSync(source);
    writeFileSync(join(source, "index.ts"), "export const value = 1;\n");
    writeFileSync(join(checkout, ".gitignore"), "local/\n");
    writeFileSync(join(checkout, ".worktreeinclude"), "local/config.json\nnotes.txt\nsrc/index.ts\n");
    const base = snapshot(checkout, "add project", git(checkout, "rev-parse", "HEAD"));
    mkdirSync(join(checkout, "local"));
    writeFileSync(join(checkout, "local", "config.json"), '{"test":true}\n');
    writeFileSync(join(checkout, "local", "private.json"), "{}\n");
    writeFileSync(join(checkout, "notes.txt"), "my notes");
    writeFileSync(join(source, "index.ts"), "export const value = 2;\n");

    const worktree = await createWorktree(source, "exec-1234567890", root);
    expect(worktree).toMatchObject({ requested: true, repo: checkout, sourceCwd: source, branch: "moshi/12345678", base });
    expect(worktree.cwd).toBe(join(worktree.path, "src"));
    expect(readFileSync(join(worktree.cwd, "index.ts"), "utf8")).toBe("export const value = 1;\n");
    expect(readFileSync(join(source, "index.ts"), "utf8")).toBe("export const value = 2;\n");
    expect(readFileSync(join(worktree.path, "local", "config.json"), "utf8")).toBe('{"test":true}\n');
    expect(existsSync(join(worktree.path, "local", "private.json"))).toBe(false);
    expect(existsSync(join(worktree.path, "notes.txt"))).toBe(false);
    writeFileSync(join(worktree.path, "local", "config.json"), '{"edited":true}\n');
    await copyWorktreeIncludes(checkout, worktree.path);
    expect(readFileSync(join(worktree.path, "local", "config.json"), "utf8")).toBe('{"edited":true}\n');
    await expect(reuseWorktree(source, worktree.path, worktree.branch)).resolves.toEqual({ repo: checkout, cwd: worktree.cwd });
  });

  it("scopes an execution's worktree when the plain name belongs to another repository", async () => {
    const root = temp();
    const checkout = repo(join(temp(), "project"));
    const other = repo(join(root, "project-12345678"), "other\n");
    const worktree = await createWorktree(checkout, "exec-12345678", root);
    expect(basename(worktree.path)).toMatch(/^project-[0-9a-f]{8}-12345678$/u);
    expect(readFileSync(join(other, "a.txt"), "utf8")).toBe("other\n");
    expect(readFileSync(join(worktree.path, "a.txt"), "utf8")).toBe("a\n");
  });

  it("refuses an occupied execution path without replacing files or registering a worktree", async () => {
    const checkout = repo();
    const root = temp();
    const occupied = join(root, `${basename(checkout)}-reserved`);
    const head = git(checkout, "rev-parse", "HEAD");
    mkdirSync(occupied);
    writeFileSync(join(occupied, "notes.txt"), "keep me");
    await expect(createWorktree(checkout, "exec-reserved", root)).rejects.toThrow(`'${occupied}' already exists`);
    expect(readFileSync(join(occupied, "notes.txt"), "utf8")).toBe("keep me");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(head);
    expect(git(checkout, "worktree", "list", "--porcelain")).not.toContain(occupied);
    expect(git(checkout, "branch", "--list", "moshi/reserved")).toBe("");

    git(checkout, "branch", "moshi/reserved", head);
    await expect(createWorktree(checkout, "exec-reserved", root)).rejects.toThrow("'moshi/reserved' already exists");
    expect(git(checkout, "rev-parse", "refs/heads/moshi/reserved")).toBe(head);
    expect(readFileSync(join(occupied, "notes.txt"), "utf8")).toBe("keep me");
  });

  it.each([
    { existing: false, emptyDestination: false },
    { existing: true, emptyDestination: false },
    { existing: false, emptyDestination: true },
  ])("rolls back a failed post-checkout hook (existing branch: $existing, empty destination: $emptyDestination)", async ({ existing, emptyDestination }) => {
    const checkout = repo();
    const root = temp();
    const hooks = temp();
    const head = git(checkout, "rev-parse", "HEAD");
    git(checkout, "config", "core.hooksPath", hooks);
    writeFileSync(join(hooks, "post-checkout"), "#!/bin/sh\necho 'checkout hook failed' >&2\nexit 1\n", { mode: 0o755 });
    const branch = "moshi/hook";
    const target = join(root, `${basename(checkout)}-hook`);
    if (existing) git(checkout, "branch", branch, head);
    if (emptyDestination) mkdirSync(target);

    const create = () => existing
      ? ensureConversationWorktree(checkout, "hook", root)
      : createWorktree(checkout, "exec-hook", root);
    await expect(create()).rejects.toThrow("checkout hook failed");
    expect(git(checkout, "branch", "--list", "--format=%(objectname)", branch)).toBe(existing ? head : "");
    expect(git(checkout, "worktree", "list", "--porcelain")).not.toContain(root);
    expect(existsSync(target)).toBe(emptyDestination);
    if (emptyDestination) {
      expect(readdirSync(target)).toEqual([]);
      rmSync(join(hooks, "post-checkout"));
      await expect(create()).resolves.toMatchObject({ path: target, branch });
      expect(readFileSync(join(target, "a.txt"), "utf8")).toBe("a\n");
    }
  });

  it("preserves an existing registration for an empty execution destination", async () => {
    const checkout = repo();
    const root = temp();
    const target = join(root, `${basename(checkout)}-reserved`);
    git(checkout, "worktree", "add", "-q", "--detach", target);
    rmSync(target, { recursive: true });
    mkdirSync(target);
    const before = git(checkout, "worktree", "list", "--porcelain");

    await expect(createWorktree(checkout, "exec-reserved", root)).rejects.toThrow(/already registered/u);
    expect(git(checkout, "worktree", "list", "--porcelain")).toBe(before);
    expect(readdirSync(target)).toEqual([]);
    expect(git(checkout, "branch", "--list", "moshi/reserved")).toBe("");
  });

  it.each(["execution", "conversation"])("resolves a relative root against the process cwd for %s worktrees", async (scope) => {
    const dir = temp();
    const checkout = repo(join(dir, "checkout"));
    const subdir = "packages";
    const source = join(checkout, subdir);
    mkdirSync(source);
    writeFileSync(join(source, "test.txt"), "nested checkout\n");
    snapshot(checkout, "add nested checkout", git(checkout, "rev-parse", "HEAD"));
    const previousCwd = process.cwd();
    process.chdir(dir);
    try {
      const root = "relative worktree root";
      const path = join(dir, root, "checkout-12345678");
      const worktree = scope === "execution"
        ? await createWorktree(source, "exec-12345678", root)
        : await ensureConversationWorktree(source, "chat-12345678", root);

      expect(worktree).toMatchObject({ path, cwd: join(path, subdir) });
      expect(readFileSync(join(worktree.cwd, "test.txt"), "utf8")).toBe("nested checkout\n");
      expect(git(worktree.cwd, "rev-parse", "--show-toplevel")).toBe(path);
      expect(existsSync(join(checkout, root))).toBe(false);
      if (scope === "conversation") {
        await expect(ensureConversationWorktree(source, "chat-12345678", root))
          .resolves.toMatchObject({ path, cwd: worktree.cwd, created: false });
      }
      await expect(orphanWorktrees(root, new Set())).resolves.toMatchObject([{ path, dirty: false }]);
      await removeCleanWorktree(join(root, basename(path)));
      expect(existsSync(path)).toBe(false);
    } finally {
      process.chdir(previousCwd);
    }
  });

  it.each([false, true])("rolls back a failed include copy while preserving branch ownership (existing: %s)", async (existing) => {
    const checkout = repo();
    const root = temp();
    const blocked = join(checkout, "blocked");
    writeFileSync(blocked, "file tracked at HEAD");
    writeFileSync(join(checkout, ".gitignore"), "*.local\n");
    const base = snapshot(checkout, "track blocking file", git(checkout, "rev-parse", "HEAD"));
    rmSync(blocked);
    mkdirSync(blocked);
    writeFileSync(join(checkout, ".worktreeinclude"), "*.local\n");
    writeFileSync(join(checkout, "a.local"), "already copied before failure");
    writeFileSync(join(blocked, "b.local"), "blocked in the new worktree");
    const branch = "moshi/12345678";
    if (existing) git(checkout, "branch", branch, base);

    const create = () => existing
      ? ensureConversationWorktree(checkout, "conv-12345678", root)
      : createWorktree(checkout, "exec-12345678", root);
    await expect(create()).rejects.toMatchObject({ code: "EEXIST" });
    expect(existsSync(join(root, `${basename(checkout)}-12345678`))).toBe(false);
    expect(git(checkout, "worktree", "list", "--porcelain")).not.toContain(root);
    expect(git(checkout, "branch", "--list", "--format=%(objectname)", branch)).toBe(existing ? base : "");
    expect(readFileSync(join(blocked, "b.local"), "utf8")).toBe("blocked in the new worktree");

    writeFileSync(join(checkout, ".worktreeinclude"), "a.local\n");
    const worktree = await create();
    expect(readFileSync(join(worktree.path, "a.local"), "utf8")).toBe("already copied before failure");
  });

  it("copies nothing if include patterns have no matches or only match an unignored file", async () => {
    const checkout = repo();
    const target = temp();
    writeFileSync(join(checkout, ".worktreeinclude"), "settings.local\n");
    await expect(copyWorktreeIncludes(checkout, target)).resolves.toBe(0);
    writeFileSync(join(checkout, "settings.local"), "not ignored by Git");
    await expect(copyWorktreeIncludes(checkout, target)).resolves.toBe(0);
    expect(existsSync(join(target, "settings.local"))).toBe(false);
  });

  it("refuses reuse from another repository, a different branch, or a copied Git pointer", async () => {
    const checkout = repo();
    const other = repo();
    const root = temp();
    const worktree = await createWorktree(checkout, "exec-12345678", root);
    const copy = join(root, "copy");
    mkdirSync(copy);
    copyFileSync(join(worktree.path, ".git"), join(copy, ".git"));
    await expect(reuseWorktree(other, worktree.path, worktree.branch)).resolves.toBeUndefined();
    await expect(reuseWorktree(checkout, worktree.path, "other")).resolves.toBeUndefined();
    await expect(reuseWorktree(checkout, copy, worktree.branch)).resolves.toBeUndefined();
    await expect(reuseWorktree(checkout, checkout, "main")).resolves.toBeUndefined();
    await expect(reuseWorktree(root, worktree.path, worktree.branch)).resolves.toBeUndefined();
    await expect(createWorktree(root, "exec-other", root)).rejects.toThrow("不在 git 仓库里");
    await expect(ensureConversationWorktree(root, "chat-other", root)).rejects.toThrow("不在 git 仓库里");
    await expect(isGitRepository(root)).resolves.toBe(false);
    await expect(isGitRepository(worktree.path)).resolves.toBe(true);
  });

  it("reports unreferenced worktrees and protects dirty ones from removal", async () => {
    const checkout = repo();
    const root = temp();
    const clean = await createWorktree(checkout, "exec-clean", root);
    const dirty = await createWorktree(checkout, "exec-dirty", root);
    mkdirSync(join(root, "ordinary-directory"));
    writeFileSync(join(root, "ordinary-file"), "");
    writeFileSync(join(dirty.path, "untracked.txt"), "draft");
    await expect(orphanWorktrees(join(root, "missing"), new Set())).resolves.toEqual([]);
    await expect(orphanWorktrees(root, new Set([clean.path]))).resolves.toEqual([
      { path: dirty.path, repo: checkout, branch: dirty.branch, dirty: true },
    ]);
    await expect(removeCleanWorktree(dirty.path)).rejects.toThrow("有未提交的改动");
    expect(readFileSync(join(dirty.path, "untracked.txt"), "utf8")).toBe("draft");
    await expect(commitAttempt(clean, "nothing to save")).resolves.toBeUndefined();
    await expect(commitAttempt({ requested: true }, "still provisioning")).resolves.toBeUndefined();
  });

  it.each([".env", ".local-notes/draft.txt"])("protects an orphan containing only the ignored file %s", async (file) => {
    const checkout = repo();
    writeFileSync(join(checkout, ".gitignore"), ".env\n.local-notes/\n");
    snapshot(checkout, "ignore local files", git(checkout, "rev-parse", "HEAD"));
    const root = temp();
    const worktree = await createWorktree(checkout, "exec-private", root);
    const orphan = { path: worktree.path, repo: checkout, branch: worktree.branch };
    await expect(orphanWorktrees(root, new Set())).resolves.toEqual([{ ...orphan, dirty: false }]);

    const localFile = join(worktree.path, file);
    mkdirSync(dirname(localFile), { recursive: true });
    writeFileSync(localFile, "local data\n");
    expect(git(worktree.path, "check-ignore", file)).toBe(file);
    expect(git(worktree.path, "status", "--porcelain", "--untracked-files=all")).toBe("");
    await expect(orphanWorktrees(root, new Set())).resolves.toEqual([{ ...orphan, dirty: true }]);
    await expect(removeCleanWorktree(worktree.path)).rejects.toThrow("Git 忽略的文件");
    expect(readFileSync(localFile, "utf8")).toBe("local data\n");
    expect(git(checkout, "worktree", "list", "--porcelain")).toContain(`worktree ${worktree.path}\n`);
  });

  it("summarizes committed and untracked changes and caps long output", async () => {
    const checkout = repo();
    const worktree = await createWorktree(checkout, "exec-12345678", temp());
    await expect(worktreeDiff({ requested: true }, 40)).resolves.toBe("");
    await expect(worktreeSummary({ requested: true, path: worktree.path })).resolves.toBe("");
    const clean = await worktreeSummary(worktree);
    expect(clean).toContain("没有已跟踪文件的改动");
    expect(clean).not.toContain("未跟踪的新文件");

    writeFileSync(join(worktree.path, "a.txt"), "result\n");
    snapshot(worktree.path, "record result", worktree.base);
    writeFileSync(join(worktree.path, "draft-01.txt"), "");
    expect(await worktreeSummary(worktree)).toContain("未跟踪的新文件：draft-01.txt\n");
    for (let index = 2; index <= 21; index += 1) {
      writeFileSync(join(worktree.path, `draft-${String(index).padStart(2, "0")}.txt`), "");
    }
    const summary = await worktreeSummary(worktree);
    expect(summary).toContain("record result");
    expect(summary).toContain("相对起点的改动");
    expect(summary).toContain("draft-20.txt 等 21 个");
    expect(summary).not.toContain("draft-21.txt");
    const full = await worktreeDiff(worktree, 10_000);
    expect(full).toContain("+result");
    await expect(worktreeDiff(worktree, 40)).resolves.toBe(`${full.slice(0, 40)}\n…（diff 共 ${full.length} 字，后面省略）`);
  });

  it("handles worktree metadata whose checkout was removed after being saved", async () => {
    const checkout = repo();
    const worktree = await createWorktree(checkout, "exec-closed", temp());
    await removeCleanWorktree(worktree.path);
    await expect(worktreeDiff(worktree, 1_000)).resolves.toBe("");
    const summary = await worktreeSummary(worktree);
    expect(summary).toContain(`分支 \`${worktree.branch}\``);
    expect(summary).not.toContain("新提交");
    expect(summary).not.toContain("未跟踪的新文件");
  });
});
