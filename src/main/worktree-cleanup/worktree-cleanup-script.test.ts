import { execFileSync } from "node:child_process";
import { cpSync, chmodSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { cleanupTest as it, type CleanupFixture } from "./worktree-cleanup-fixture";
import { worktreeCleanupScript } from "./worktree-cleanup-script";

type Worktree = Record<string, any>;

async function scan(fixture: CleanupFixture, dirs: string[], extra: Record<string, unknown> = {}, path?: string): Promise<{ worktrees: Worktree[]; [key: string]: any }> {
  return await fixture.run({ op: "scan", dirs, ...extra }, path ? { path } : {}) as { worktrees: Worktree[] };
}

const byName = (worktrees: Worktree[], name: string): Worktree => {
  const found = worktrees.find((worktree) => worktree.path.endsWith(`/${name}`));
  if (!found) throw new Error(`no ${name} in ${worktrees.map((worktree) => worktree.path).join(", ")}`);
  return found;
};

function removeRequest(worktree: Worktree, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    op: "remove",
    common: worktree.common,
    path: worktree.path,
    expect: { head: worktree.head ?? null, branch: worktree.branch ?? null, status: worktree.status?.digest ?? null,
      ignored: worktree.ignored?.digest ?? null, missing: worktree.missing, unpushed: worktree.unpushed ?? null, landed: worktree.landed ?? null,
      detachedCommits: worktree.detachedCommits ?? null, submodules: worktree.submodules === true },
    deleteBranch: true,
    ...extra,
  };
}

// Real git and python3 several times per test: under a full parallel run one can pass 5 seconds.
describe.concurrent("worktree cleanup host script: scan", { timeout: 30_000 }, () => {
  it("lists every linked worktree once, never the main checkout, with the evidence for each", async ({ fixture, repository: { repo, wt } }) => {
    // Two directories of the same repository (the main checkout and a worktree) find it once.
    const answer = await scan(fixture, [repo, wt("wt-merged"), join(fixture.root, "no-such-dir")]);
    expect(answer.ok).toBe(true);
    expect(answer.repos).toHaveLength(1);
    expect(answer.repos[0].main).toBe(repo);
    const paths = answer.worktrees.map((worktree) => worktree.path);
    expect(paths).not.toContain(repo);
    expect(paths).toHaveLength(11);

    const merged = byName(answer.worktrees, "wt-merged");
    expect(merged).toMatchObject({ branch: "merged", detached: false, missing: false, locked: null, landed: "main", unpushed: 0, branchSafe: true, submodules: false, nested: [] });
    expect(merged.status).toMatchObject({ ok: true, changes: 0 });
    expect(merged.ignored).toMatchObject({ count: 0, complete: true });
    expect(merged.activity).toBeGreaterThan(0);

    const dirty = byName(answer.worktrees, "wt-dirty");
    expect(dirty.status.changes).toBe(2);
    expect(dirty.status.samples).toEqual([[" M", "a.txt"], ["??", "new.txt"]]);

    const unpushed = byName(answer.worktrees, "wt-unpushed");
    expect(unpushed).toMatchObject({ unpushed: 1, landed: null, branchSafe: false });

    // .env and debug.log exist nowhere else (a log can be the only copy of a run); node_modules is
    // regenerable; config.local is identical in the main checkout.
    const ignored = byName(answer.worktrees, "wt-ignored");
    expect(ignored.ignored).toMatchObject({ count: 2, samples: [".env", "debug.log"], complete: true });

    const detached = byName(answer.worktrees, "wt-detached");
    expect(detached).toMatchObject({ detached: true, branch: null, detachedCommits: 1 });

    expect(byName(answer.worktrees, "wt-locked").locked).toBe("keep me");
    const gone = byName(answer.worktrees, "wt-gone");
    expect(gone).toMatchObject({ missing: true, branch: "gone", landed: "main", branchSafe: true });
    expect(gone.status).toBeUndefined();

    expect(byName(answer.worktrees, "wt-outer").nested).toEqual([join(wt("wt-outer"), "inner")]);
    expect(byName(answer.worktrees, "inner").nested).toEqual([]);
    expect(byName(answer.worktrees, "wt 中文 空格")).toMatchObject({ branch: "feat/空格", utf8: true, landed: "main" });
    expect(byName(answer.worktrees, "wt-sub").submodules).toBe(true);
    expect(answer.tmux).toEqual([]);
  });

  it("names a deinitialized submodule whose repository is kept, not one that was never initialized", async ({ fixture, repository: { repo, wt } }) => {
    // Deinitialized: nothing of it is left in the checkout, but its repository (and any commit made there) is.
    await fixture.git(wt("wt-sub"), "submodule", "deinit", "-q", "-f", "sub");
    expect(existsSync(join(wt("wt-sub"), "sub", ".git"))).toBe(false);
    expect(existsSync(join(repo, ".git", "worktrees", "wt-sub", "modules", "sub"))).toBe(true);
    // Never initialized: the same commit checked out in a new worktree.
    await fixture.git(repo, "worktree", "add", "-q", "--detach", wt("wt-sub-plain"), "withsub");
    const worktrees = (await scan(fixture, [repo])).worktrees;
    expect(byName(worktrees, "wt-sub").submodules).toBe(true);
    expect(byName(worktrees, "wt-sub-plain").submodules).toBe(false);
    // As git sees them, without --force.
    await expect(fixture.git(repo, "worktree", "remove", wt("wt-sub"))).rejects.toThrow("containing submodules");
    await fixture.git(repo, "worktree", "remove", wt("wt-sub-plain"));
  });

  it("finds a repository through the worktrees under a seed root, and resolves probes on the host", async ({ fixture, repository: { repo } }) => {
    const seed = join(fixture.home, ".moshi", "worktrees");
    mkdirSync(seed, { recursive: true });
    await fixture.git(repo, "worktree", "add", "-q", "-b", "moshi/abcd", join(seed, "repo-abcd"));
    symlinkSync(join(seed, "repo-abcd"), join(fixture.root, "link"));
    const answer = await scan(fixture, [], { seedRoots: ["~/.moshi/worktrees"], probes: [{ k: "s:1:0", p: join(fixture.root, "link", "src") }, { k: "s:2:0", p: join(fixture.root, "link") }, { k: "bad", p: "relative" }] });
    expect(answer.repos.map((entry: { main: string }) => entry.main)).toEqual([repo]);
    expect(byName(answer.worktrees, "repo-abcd").branch).toBe("moshi/abcd");
    // A missing directory resolves to nothing; a symlink to the worktree resolves into it.
    expect(answer.probes).toEqual({ "s:1:0": null, "s:2:0": join(seed, "repo-abcd"), bad: null });
  });

  it("names a reused default branch's worktree by its unpushed commits, never as landed in itself", async ({ fixture, repository: { repo } }) => {
    await fixture.git(repo, "checkout", "-q", "-b", "elsewhere");
    await fixture.git(repo, "worktree", "add", "-q", join(fixture.root, "wt-main"), "main");
    const wtMain = join(fixture.root, "wt-main");
    fixture.write(join(wtMain, "m.txt"), "m\n");
    await fixture.git(wtMain, "add", "m.txt");
    await fixture.git(wtMain, "commit", "-qm", "m");
    const worktree = byName((await scan(fixture, [repo])).worktrees, "wt-main");
    expect(worktree).toMatchObject({ branch: "main", unpushed: 1, branchSafe: false });
    // refs/heads/main is the branch itself; origin/main lacks the commit.
    expect(worktree.landed).toBeNull();
  });

  it("lists tmux panes in worktrees from every tmux server of the user, found in the process list, only when asked", async ({ fixture, repository: { repo, wt } }) => {
    // No tmux server in the process list and no socket: nothing runs, whether or not tmux is installed.
    expect((await scan(fixture, [repo], { tmux: true })).tmux).toEqual([]);
    const bin = fixture.fakeTmux([
      { session: "theirs", pane: "%1", path: join(wt("wt-merged"), "src") },
      { session: "elsewhere", pane: "%2", path: fixture.home },
    ]);
    mkdirSync(join(wt("wt-merged"), "src"));
    expect((await scan(fixture, [repo], { tmux: true }, bin)).tmux).toEqual([{ session: "theirs", pane: "%1", path: join(wt("wt-merged"), "src") }]);
    expect((await scan(fixture, [repo], { tmux: false }, bin)).tmux).toEqual([]);
    // Servers on other sockets (tmux -L work, tmux -S /path) are named by their socket, so they never pass for Moshi's.
    const shared = join(fixture.root, "shared.sock");
    fixture.fakeTmux([{ session: "theirs", pane: "%1", path: wt("wt-merged") }], ["tmux new -s main", "tmux -L work new", `/usr/bin/tmux -S ${shared} attach`]);
    expect((await scan(fixture, [repo], { tmux: true }, bin)).tmux).toEqual([
      { session: `${shared}:theirs`, pane: `${shared}:%1`, path: wt("wt-merged") },
      { session: "theirs", pane: "%1", path: wt("wt-merged") },
      { session: "work:theirs", pane: "work:%1", path: wt("wt-merged") },
    ]);
  });

  it("says tmux is unknown when a running server cannot be read", async ({ fixture, repository: { repo } }) => {
    const bin = fixture.fakeTmux([]);
    writeFileSync(join(bin, "tmux"), "#!/bin/sh\necho 'error connecting to /tmp/tmux-1/default (Permission denied)' >&2\nexit 1\n");
    chmodSync(join(bin, "tmux"), 0o755);
    expect((await scan(fixture, [repo], { tmux: true }, bin)).tmux).toBeNull();
    // The process list shows a server, so "no server running" is not believed either.
    writeFileSync(join(bin, "tmux"), "#!/bin/sh\necho 'no server running on /tmp/tmux-1/default' >&2\nexit 1\n");
    expect((await scan(fixture, [repo], { tmux: true }, bin)).tmux).toBeNull();
    fixture.fakeTmux([], []);
    expect((await scan(fixture, [repo], { tmux: true }, bin)).tmux).toEqual([]);
  });

  it("marks every row it had no time for as unverified, never as clean", async ({ fixture, repository: { repo } }) => {
    // The scan stops starting rows 3 seconds before its end: a 5-second budget leaves almost none.
    const answer = await fixture.run({ op: "scan", dirs: [repo], seconds: 5 }) as { worktrees: Worktree[]; truncated: boolean };
    const unchecked = answer.worktrees.filter((worktree) => worktree.status?.ok === false);
    expect(answer.truncated || unchecked.length === 0).toBe(true);
    for (const worktree of unchecked) expect(worktree.status).toEqual({ ok: false, error: "timeout" });
  });

  it("answers a bad request with an error, not a traceback", async ({ fixture }) => {
    expect(await fixture.run({ op: "nope" })).toEqual({ v: 1, error: "request" });
    expect(await fixture.run({ op: "remove", common: "relative", path: "/x", expect: {} })).toMatchObject({ ok: false, code: "request" });
    expect(await fixture.run({ op: "scan", dirs: [], only: "relative" })).toEqual({ v: 1, error: "request" });
  });
});

describe.concurrent("worktree cleanup host script: remove", { timeout: 30_000 }, () => {
  it("removes a merged worktree and deletes its branch because every commit is in main", async ({ fixture, repository: { repo, wt } }) => {
    const merged = byName((await scan(fixture, [repo])).worktrees, "wt-merged");
    // No prune: it would also drop the record of wt-gone, which nobody asked to remove.
    expect(await fixture.run(removeRequest(merged))).toEqual({
      v: 1, ok: true, removed: true, branch: { name: "merged", outcome: "deleted" },
      stages: { evidence: expect.any(Number), nested: expect.any(Number), recheck: expect.any(Number), gitRemove: expect.any(Number), branch: expect.any(Number) },
    });
    expect(existsSync(wt("wt-merged"))).toBe(false);
    expect(await fixture.git(repo, "branch", "--list", "merged")).toBe("");
    expect(await fixture.git(repo, "worktree", "list")).toContain("wt-gone");
    expect(await fixture.git(repo, "worktree", "list")).not.toContain("wt-merged");
  });

  it("drops a gone worktree's record alone, never another gone worktree's", async ({ fixture, repository: { repo, wt } }) => {
    await fixture.git(repo, "worktree", "add", "-q", "--detach", wt("wt-gone2"));
    fixture.write(join(wt("wt-gone2"), "d.txt"), "d\n");
    await fixture.git(wt("wt-gone2"), "add", "d.txt");
    await fixture.git(wt("wt-gone2"), "commit", "-qm", "only here");
    renameSync(wt("wt-gone2"), join(fixture.root, "moved-away"));
    const worktrees = (await scan(fixture, [repo])).worktrees;
    expect(await fixture.run(removeRequest(byName(worktrees, "wt-gone")))).toMatchObject({ ok: true, branch: { name: "gone", outcome: "deleted" } });
    const listed = await fixture.git(repo, "worktree", "list");
    expect(listed).not.toContain("wt-gone ");
    // The moved worktree keeps its record (and with it the only name of its commit).
    expect(listed).toContain("wt-gone2");
  });

  it("keeps a branch with commits on no remote, and keeps every branch when asked to", async ({ fixture, repository: { repo } }) => {
    const worktrees = (await scan(fixture, [repo])).worktrees;
    expect(await fixture.run(removeRequest(byName(worktrees, "wt-unpushed")))).toMatchObject({ ok: true, branch: { name: "unpushed", outcome: "kept", reason: "unmerged" } });
    expect(await fixture.git(repo, "branch", "--list", "unpushed")).toContain("unpushed");
    expect(await fixture.run(removeRequest(byName(worktrees, "wt 中文 空格"), { deleteBranch: false }))).toMatchObject({ ok: true, branch: { name: "feat/空格", outcome: "kept", reason: "option" } });
    expect(await fixture.git(repo, "branch", "--list", "feat/*")).toContain("feat/空格");
  });

  it("deletes a pushed branch whose commits are all on the remote", async ({ fixture, repository: { repo, wt } }) => {
    await fixture.git(wt("wt-unpushed"), "push", "-q", "origin", "unpushed");
    expect(await fixture.run(removeRequest(byName((await scan(fixture, [repo])).worktrees, "wt-unpushed")))).toMatchObject({ ok: true, branch: { outcome: "deleted" } });
  });

  it("leaves uncommitted changes to git unless forced, and removes them with --force", async ({ fixture, repository: { repo, wt } }) => {
    const dirty = byName((await scan(fixture, [repo])).worktrees, "wt-dirty");
    const refused = await fixture.run(removeRequest(dirty));
    expect(refused).toMatchObject({ ok: false, code: "git" });
    expect(String(refused.error)).toContain("modified or untracked");
    expect(existsSync(join(wt("wt-dirty"), "new.txt"))).toBe(true);
    expect(await fixture.run(removeRequest(dirty, { force: true }))).toMatchObject({ ok: true });
    expect(existsSync(wt("wt-dirty"))).toBe(false);
  });

  it("refuses an edit that kept the size and put the modification time back", async ({ fixture, repository: { repo, wt } }) => {
    const ignored = byName((await scan(fixture, [repo])).worktrees, "wt-ignored");
    const env = join(wt("wt-ignored"), ".env");
    const before = statSync(env);
    fixture.write(env, "SECRET=9\n");
    utimesSync(env, before.atime, before.mtime);
    expect(statSync(env).size).toBe(before.size);
    expect(await fixture.run(removeRequest(ignored))).toEqual({ v: 1, ok: false, code: "changed", error: "ignored" });
  });

  it("will not confirm more changed files than its check covers", async ({ fixture, repository: { repo, wt } }) => {
    for (let index = 0; index < 12; index += 1) fixture.write(join(wt("wt-merged"), `u${index}.txt`), "x\n");
    const merged = byName((await fixture.run({ op: "scan", dirs: [repo], digestLimit: 10 })).worktrees as Worktree[], "wt-merged");
    expect(merged.status).toMatchObject({ ok: true, changes: 12, covered: false });
    expect(await fixture.run(removeRequest(merged, { force: true, digestLimit: 10 }))).toMatchObject({ ok: false, code: "too-many" });
    expect(existsSync(join(wt("wt-merged"), "u0.txt"))).toBe(true);
  });

  it("refuses when a file the user was shown changed after they confirmed, not only when the list of files did", async ({ fixture, repository: { repo, wt } }) => {
    const worktrees = (await scan(fixture, [repo])).worktrees;
    // Same `git status` lines, new content: an edit to a file that was already modified.
    fixture.write(join(wt("wt-dirty"), "a.txt"), "changed again, and longer\n");
    expect(await fixture.run(removeRequest(byName(worktrees, "wt-dirty"), { force: true }))).toEqual({ v: 1, ok: false, code: "changed", error: "status" });
    // Same at-risk path, new content.
    fixture.write(join(wt("wt-ignored"), ".env"), "SECRET=2\nMORE=1\n");
    expect(await fixture.run(removeRequest(byName(worktrees, "wt-ignored")))).toEqual({ v: 1, ok: false, code: "changed", error: "ignored" });
    expect(existsSync(join(wt("wt-dirty"), "new.txt"))).toBe(true);
    expect(existsSync(join(wt("wt-ignored"), ".env"))).toBe(true);
  });

  it("counts ignored build output the main checkout lacks as at risk; only package-manager directories are regenerable", async ({ fixture, repository: { repo, wt } }) => {
    fixture.write(join(wt("wt-merged"), "build", "only-here.bin"), "x\n");
    fixture.write(join(wt("wt-merged"), "node_modules", "pkg", "index.js"), "x\n");
    fixture.write(join(wt("wt-merged"), ".vite-cache", "dep.js"), "x\n");
    fixture.write(join(repo, ".gitignore"), ".env\nnode_modules/\n.vite-cache/\nconfig.local\n*.log\nbuild/\n");
    fixture.write(join(wt("wt-merged"), ".gitignore"), ".env\nnode_modules/\n.vite-cache/\nconfig.local\n*.log\nbuild/\n");
    await fixture.git(wt("wt-merged"), "update-index", "--assume-unchanged", ".gitignore");
    const ignored = byName((await scan(fixture, [repo])).worktrees, "wt-merged").ignored;
    expect(ignored).toMatchObject({ count: 1, samples: ["build/"], complete: true });
    expect(ignored.regenerable).toContain(".vite-cache/");
  });

  it("allows gitignored SwiftPM and Xcode dependency cache repositories, while still refusing non-ignored or user nested repos", async ({ fixture, repository: { repo, wt } }) => {
    fixture.write(join(wt("wt-merged"), ".gitignore"), ".env\nnode_modules/\nconfig.local\n*.log\n.build/\nDerivedData/\n");
    await fixture.git(wt("wt-merged"), "update-index", "--assume-unchanged", ".gitignore");
    await fixture.git(fixture.root, "init", "-q", "-b", "main", join(wt("wt-merged"), "ios", "Pkg", ".build", "checkouts", "Dep"));
    await fixture.git(fixture.root, "init", "-q", "--bare", join(wt("wt-merged"), "ios", "Pkg", ".build", "repositories", "Dep-1234"));
    await fixture.git(fixture.root, "init", "-q", "-b", "main", join(wt("wt-merged"), "ios", "DerivedData", "SourcePackages", "checkouts", "WebRTC"));
    await fixture.git(fixture.root, "init", "-q", "--bare", join(wt("wt-merged"), "ios", "DerivedData", "SourcePackages", "repositories", "WebRTC-abcd"));
    const scanned = await scan(fixture, [repo], { only: wt("wt-merged"), checkNested: true });
    const merged = byName(scanned.worktrees, "wt-merged");
    expect(merged.nestedBlocker).toBeUndefined();
    expect(await fixture.run(removeRequest(merged))).toMatchObject({ ok: true });
    expect(existsSync(wt("wt-merged"))).toBe(false);

    // Non-ignored .build/checkouts nested repo is still refused, and scan with checkNested reports it upfront.
    await fixture.git(fixture.root, "init", "-q", "-b", "main", join(wt("wt-unpushed"), ".build", "checkouts", "UserRepo"));
    const preflight = await scan(fixture, [repo], { only: wt("wt-unpushed"), checkNested: true });
    expect(byName(preflight.worktrees, "wt-unpushed").nestedBlocker).toMatchObject({
      code: "nested",
      path: expect.stringContaining(join(".build", "checkouts", "UserRepo", ".git")),
    });
    expect(await fixture.run(removeRequest(byName(preflight.worktrees, "wt-unpushed"), { force: true }))).toMatchObject({ ok: false, code: "nested" });
    expect(existsSync(wt("wt-unpushed"))).toBe(true);
  });

  it("refuses when another repository sits inside the worktree, even in an ignored directory, but not for its own submodule", async ({ fixture, repository: { repo, wt } }) => {
    const worktrees = (await scan(fixture, [repo])).worktrees;
    const merged = byName(worktrees, "wt-merged");
    await fixture.git(fixture.root, "init", "-q", "-b", "main", join(wt("wt-merged"), "node_modules", "cloned"));
    const refused = await fixture.run(removeRequest(merged));
    expect(refused).toMatchObject({ ok: false, code: "nested" });
    expect(String(refused.error)).toContain(join("node_modules", "cloned", ".git"));
    expect(existsSync(join(wt("wt-merged"), "node_modules", "cloned"))).toBe(true);
    expect(await fixture.run(removeRequest(byName(worktrees, "wt-sub"), { force: true }))).toMatchObject({ ok: true });
    expect(existsSync(wt("wt-sub"))).toBe(false);
  });

  it("finds a bare repository and a stray git file inside, but lets an ordinary file named .git be", async ({ fixture, repository: { repo, wt } }) => {
    const worktrees = (await scan(fixture, [repo])).worktrees;
    const bare = join(wt("wt-merged"), "node_modules", "mirror.git");
    await fixture.git(fixture.root, "init", "-q", "--bare", bare);
    expect(await fixture.run(removeRequest(byName(worktrees, "wt-merged")))).toMatchObject({ ok: false, code: "nested", error: bare });
    // A git file that points into this repository but is not a declared submodule is someone else's checkout.
    fixture.write(join(wt("wt-dirty"), "vendor", "lib", ".git"), `gitdir: ${join(repo, ".git", "modules", "lib")}\n`);
    const dirty = byName((await scan(fixture, [repo])).worktrees, "wt-dirty");
    expect(await fixture.run(removeRequest(dirty, { force: true }))).toMatchObject({ ok: false, code: "nested" });
    fixture.write(join(wt("wt-ignored"), "docs", ".git"), "not a git file\n");
    const ignored = byName((await scan(fixture, [repo])).worktrees, "wt-ignored");
    expect(await fixture.run(removeRequest(ignored, { force: true }))).toMatchObject({ ok: true });
  });

  it("refuses when the worktree changed after the user confirmed it", async ({ fixture, repository: { repo, wt } }) => {
    const worktrees = (await scan(fixture, [repo])).worktrees;
    fixture.write(join(wt("wt-merged"), "late.txt"), "late\n");
    expect(await fixture.run(removeRequest(byName(worktrees, "wt-merged"), { force: true }))).toEqual({ v: 1, ok: false, code: "changed", error: "status" });
    // An ignored file that was a copy of the main checkout's no longer is: git status says nothing, the check does.
    fixture.write(join(wt("wt-ignored"), "config.local"), "edited\n");
    expect(await fixture.run(removeRequest(byName(worktrees, "wt-ignored")))).toEqual({ v: 1, ok: false, code: "changed", error: "ignored" });
    fixture.write(join(wt("wt-unpushed"), "d.txt"), "d\n");
    await fixture.git(wt("wt-unpushed"), "add", "d.txt");
    await fixture.git(wt("wt-unpushed"), "commit", "-qm", "d");
    expect(await fixture.run(removeRequest(byName(worktrees, "wt-unpushed")))).toEqual({ v: 1, ok: false, code: "changed", error: "head" });
    for (const name of ["wt-merged", "wt-ignored", "wt-unpushed"]) expect(existsSync(wt(name))).toBe(true);
  });

  it("refuses a checkout if its commits become unpushed after confirmation", async ({ fixture, repository: { repo, wt } }) => {
    const head = (await fixture.git(wt("wt-unpushed"), "rev-parse", "HEAD")).trim();
    await fixture.git(repo, "update-ref", "refs/remotes/origin/topic", head);
    const candidate = byName((await scan(fixture, [repo])).worktrees, "wt-unpushed");
    expect(candidate.unpushed).toBe(0);

    await fixture.git(repo, "update-ref", "-d", "refs/remotes/origin/topic");
    expect(await fixture.run(removeRequest(candidate))).toMatchObject({ ok: false, code: "changed", error: "unpushed" });
    expect(existsSync(candidate.path)).toBe(true);
  });

  it("refuses a detached checkout once nothing else names its commits, its directory there or gone", async ({ fixture, repository: { repo, wt } }) => {
    for (const name of ["wt-tagged", "wt-tagged-gone"]) {
      await fixture.git(repo, "worktree", "add", "-q", "--detach", wt(name));
      fixture.write(join(wt(name), "t.txt"), name);
      await fixture.git(wt(name), "add", "t.txt");
      await fixture.git(wt(name), "commit", "-qm", name);
      await fixture.git(wt(name), "tag", name);
    }
    renameSync(wt("wt-tagged-gone"), join(fixture.root, "moved-away"));
    const worktrees = (await scan(fixture, [repo])).worktrees;
    for (const name of ["wt-tagged", "wt-tagged-gone"]) {
      const candidate = byName(worktrees, name);
      expect(candidate).toMatchObject({ detached: true, detachedCommits: 0 });
      await fixture.git(repo, "tag", "-d", name);
      expect(await fixture.run(removeRequest(candidate)), name).toMatchObject({ ok: false, code: "changed", error: "detached" });
    }
    expect(existsSync(wt("wt-tagged"))).toBe(true);
    expect(await fixture.git(repo, "worktree", "list")).toContain("wt-tagged-gone");
  });

  it("asks again right before removing, after the walk through the worktree, what its commits hang on", async ({ fixture, repository: { repo, wt } }) => {
    for (const name of ["wt-untagged", "wt-moved"]) {
      await fixture.git(repo, "worktree", "add", "-q", "--detach", wt(name));
      fixture.write(join(wt(name), "t.txt"), name);
      await fixture.git(wt(name), "add", "t.txt");
      await fixture.git(wt(name), "commit", "-qm", name);
      await fixture.git(wt(name), "tag", name);
    }
    const worktrees = (await scan(fixture, [repo])).worktrees;
    // The tmux listing runs after the walk: a tmux that changes the repository is a change during it.
    const during = (command: string): string => {
      const bin = fixture.fakeTmux([]);
      writeFileSync(join(bin, "tmux"), `#!/bin/sh\n${command} >/dev/null 2>&1\n`);
      return bin;
    };
    const untagged = during(`git -C '${repo}' tag -d wt-untagged`);
    expect(await fixture.run(removeRequest(byName(worktrees, "wt-untagged"), { tmux: true }), { path: untagged })).toMatchObject({ ok: false, code: "changed", error: "detached" });
    const moved = during(`git -C '${wt("wt-moved")}' commit --allow-empty -m later`);
    expect(await fixture.run(removeRequest(byName(worktrees, "wt-moved"), { tmux: true }), { path: moved })).toMatchObject({ ok: false, code: "changed", error: "head" });
    // A file saved meanwhile, where --force would take it along.
    const saved = during(`echo work > '${join(wt("wt-dirty"), "just-saved.txt")}'`);
    expect(await fixture.run(removeRequest(byName(worktrees, "wt-dirty"), { tmux: true, force: true }), { path: saved })).toMatchObject({ ok: false, code: "changed", error: "status" });
    expect(existsSync(join(wt("wt-dirty"), "just-saved.txt"))).toBe(true);
    for (const name of ["wt-untagged", "wt-moved"]) expect(existsSync(wt(name)), name).toBe(true);
  });

  it("never takes along a submodule's repository the user was not shown", async ({ fixture, repository: { repo, wt } }) => {
    const unshared = async (checkout: string, name: string): Promise<string> => {
      await fixture.git(checkout, "submodule", "update", "-q", "--init");
      fixture.write(join(checkout, "sub", "private.txt"), name);
      await fixture.git(join(checkout, "sub"), "add", "private.txt");
      await fixture.git(join(checkout, "sub"), "commit", "-qm", "private");
      await fixture.git(checkout, "submodule", "deinit", "-q", "-f", "sub");
      return join(repo, ".git", "worktrees", name, "modules", "sub");
    };
    for (const name of ["wt-forced", "wt-away"]) await fixture.git(repo, "worktree", "add", "-q", "--detach", wt(name), "withsub");
    // Confirmed with --force for an edit, before the submodule was ever there.
    fixture.write(join(wt("wt-forced"), "a.txt"), "edited\n");
    const forced = byName((await scan(fixture, [repo])).worktrees, "wt-forced");
    expect(forced).toMatchObject({ submodules: false, status: { changes: 1 } });
    const forcedRepository = await unshared(wt("wt-forced"), "wt-forced");
    expect(await fixture.run(removeRequest(forced, { force: true }))).toMatchObject({ ok: false, code: "changed", error: "submodules" });
    expect(existsSync(forcedRepository)).toBe(true);
    // A missing directory: git drops the record without --force, with the repository inside it.
    const awayRepository = await unshared(wt("wt-away"), "wt-away");
    renameSync(wt("wt-away"), join(fixture.root, "moved-away"));
    const away = byName((await scan(fixture, [repo])).worktrees, "wt-away");
    expect(away).toMatchObject({ missing: true, submodules: true });
    expect(await fixture.run(removeRequest({ ...away, submodules: false }))).toMatchObject({ ok: false, code: "changed", error: "submodules" });
    expect(existsSync(awayRepository)).toBe(true);
    expect(await fixture.run(removeRequest(away))).toMatchObject({ ok: true });
  });

  it("counts on submodules when two records name the same missing worktree", async ({ fixture, repository: { repo, wt } }) => {
    const gone = byName((await scan(fixture, [repo])).worktrees, "wt-gone");
    expect(gone).toMatchObject({ missing: true, submodules: false });
    const records = join(repo, ".git", "worktrees");
    for (const copy of ["aaa", "zzz"]) {
      cpSync(join(records, "wt-gone"), join(records, copy), { recursive: true });
      writeFileSync(join(records, copy, "gitdir"), `${join(wt("wt-gone"), "..")}/./wt-gone/.git\n`);
    }
    mkdirSync(join(records, "wt-gone", "modules"));
    expect(await fixture.run(removeRequest(gone))).toMatchObject({ ok: false, code: "changed", error: "submodules" });
    expect(existsSync(join(records, "wt-gone", "modules"))).toBe(true);
    for (const row of (await scan(fixture, [repo])).worktrees.filter((w) => w.path.endsWith("wt-gone"))) expect(row.submodules).toBe(true);
  });

  it("deletes read-only directories too, which git gives up on once it has started", async ({ fixture, repository: { repo, wt } }) => {
    // As in Go's module cache.
    for (const name of ["a", "b", "c"]) fixture.write(join(wt("wt-ignored"), "node_modules", name, "deep", "file.js"), name);
    for (const name of ["a", "b", "c"]) for (const dir of [`${name}/deep`, name]) chmodSync(join(wt("wt-ignored"), "node_modules", dir), 0o555);
    const ignored = byName((await scan(fixture, [repo])).worktrees, "wt-ignored");
    expect(await fixture.run(removeRequest(ignored, { force: true }))).toMatchObject({ ok: true, branch: { name: "ignored", outcome: "deleted" } });
    expect(existsSync(wt("wt-ignored"))).toBe(false);
    expect(await fixture.git(repo, "worktree", "list")).not.toContain("wt-ignored");
  });

  it("refuses, before anything is deleted, when a directory in it is another user's", async ({ fixture, repository: { repo, wt } }) => {
    // Whoever runs it owns nothing, as with what a container wrote as root.
    const script = worktreeCleanupScript.replace("os.geteuid()", "-1");
    expect(script).not.toBe(worktreeCleanupScript);
    const theirs = join(wt("wt-ignored"), "node_modules", "x");
    mkdirSync(join(wt("wt-merged"), "empty"));
    for (const dir of [theirs, join(wt("wt-merged"), "empty")]) chmodSync(dir, 0o555);
    const { worktrees } = await fixture.run({ op: "scan", dirs: [repo], checkNested: true }, { script }) as { worktrees: Worktree[] };
    expect(byName(worktrees, "wt-ignored").nestedBlocker).toEqual({ code: "undeletable", path: theirs });
    expect(await fixture.run(removeRequest(byName(worktrees, "wt-ignored"), { force: true }), { script })).toEqual({ v: 1, ok: false, code: "undeletable", error: theirs });
    expect(existsSync(join(theirs, "index.js"))).toBe(true);
    // An empty one goes with the directory it is in.
    expect(await fixture.run(removeRequest(byName(worktrees, "wt-merged")), { script })).toMatchObject({ ok: true });
    chmodSync(theirs, 0o755);
  });

  it("leaves a repository that took the worktree's place while git was being started", async ({ fixture, repository: { repo, wt } }) => {
    const merged = byName((await scan(fixture, [repo])).worktrees, "wt-merged");
    const bin = join(fixture.root, "swapping");
    mkdirSync(bin);
    // The same directory, but its record is gone and it is a repository of its own by then.
    writeFileSync(join(bin, "git"), `#!/bin/sh
PATH=\${PATH#*:}
case "$*" in *worktree\\ remove*) rm '${wt("wt-merged")}/.git'; git -C '${repo}' worktree prune; git init -q '${wt("wt-merged")}'; echo new > '${wt("wt-merged")}/new.txt' ;; esac
exec git "$@"
`);
    chmodSync(join(bin, "git"), 0o755);
    expect(await fixture.run(removeRequest(merged), { path: bin })).toMatchObject({ ok: false, code: "git" });
    expect(existsSync(join(wt("wt-merged"), "new.txt"))).toBe(true);
    expect(existsSync(join(wt("wt-merged"), ".git", "HEAD"))).toBe(true);
  });

  it.runIf(process.platform === "darwin")("says where the rest is when a file cannot be deleted at all", async ({ fixture, repository: { repo, wt } }) => {
    const kept = join(wt("wt-ignored"), "node_modules", "x", "index.js");
    fixture.write(join(wt("wt-ignored"), "node_modules", "z", "index.js"), "z\n");
    const ignored = byName((await scan(fixture, [repo])).worktrees, "wt-ignored");
    execFileSync("chflags", ["uchg", kept]);
    try {
      expect(await fixture.run(removeRequest(ignored, { force: true }))).toEqual({ v: 1, ok: false, code: "left", error: wt("wt-ignored") });
      expect(await fixture.git(repo, "worktree", "list")).not.toContain("wt-ignored");
      // All but that file is gone; the directory it was in may have moved up.
      expect(readdirSync(wt("wt-ignored"), { recursive: true }).filter((name) => String(name).endsWith("index.js"))).toHaveLength(1);
    } finally {
      execFileSync("chflags", ["-R", "nouchg", wt("wt-ignored")]);
    }
  });

  it("never removes the main checkout, a locked worktree or one with another worktree inside", async ({ fixture, repository: { repo, wt } }) => {
    const worktrees = (await scan(fixture, [repo])).worktrees;
    const merged = byName(worktrees, "wt-merged");
    expect(await fixture.run({ ...removeRequest(merged), path: repo, expect: { head: merged.head, branch: "main", status: merged.status.digest, ignored: merged.ignored.digest, missing: false } })).toMatchObject({ ok: false, code: "main" });
    expect(await fixture.run(removeRequest(byName(worktrees, "wt-locked")))).toMatchObject({ ok: false, code: "locked" });
    expect(await fixture.run(removeRequest(byName(worktrees, "wt-outer"), { force: true }))).toMatchObject({ ok: false, code: "nested" });
    // Another repository's worktree inside counts too, through the paths Moshi passes.
    expect(await fixture.run(removeRequest(merged, { others: [join(wt("wt-merged"), "deep", "x")] }))).toMatchObject({ ok: false, code: "nested" });
    expect(existsSync(repo)).toBe(true);
    for (const name of ["wt-merged", "wt-locked", "wt-outer"]) expect(existsSync(wt(name))).toBe(true);
  });

  it("never removes a worktree above the home directory, or one replaced by a symlink", async ({ fixture, repository: { repo, wt } }) => {
    const home = join(wt("wt-merged"), "home");
    mkdirSync(home);
    const scanned = await fixture.run({ op: "scan", dirs: [repo] }, { home }) as { worktrees: Worktree[] };
    const merged = byName(scanned.worktrees, "wt-merged");
    expect(merged.protected).toBe(true);
    expect(byName(scanned.worktrees, "wt-dirty").protected).toBe(false);
    expect(await fixture.run(removeRequest(merged, { force: true }), { home })).toMatchObject({ ok: false, code: "protected" });
    const dirty = byName((await scan(fixture, [repo])).worktrees, "wt-unpushed");
    renameSync(wt("wt-unpushed"), join(fixture.root, "moved"));
    symlinkSync(join(fixture.root, "moved"), wt("wt-unpushed"));
    expect(byName((await scan(fixture, [repo])).worktrees, "wt-unpushed").protected).toBe(true);
    expect(await fixture.run(removeRequest(dirty))).toMatchObject({ ok: false, code: "protected" });
    expect(existsSync(join(fixture.root, "moved", "c.txt"))).toBe(true);
    expect(existsSync(join(home))).toBe(true);
  });

  it("refuses a worktree with a tmux pane the user did not see, and goes ahead for one they did", async ({ fixture, repository: { repo, wt } }) => {
    const merged = byName((await scan(fixture, [repo])).worktrees, "wt-merged");
    const bin = fixture.fakeTmux([{ session: "theirs", pane: "%1", path: wt("wt-merged") }, { session: "theirs", pane: "%2", path: wt("wt-merged") }]);
    expect(await fixture.run(removeRequest(merged, { tmux: true }), { path: bin })).toMatchObject({ ok: false, code: "running" });
    // A second pane of a session the user saw is not one they saw.
    expect(await fixture.run(removeRequest(merged, { tmux: true, allowPanes: ["theirs\t%1"] }), { path: bin })).toMatchObject({ ok: false, code: "running" });
    expect(existsSync(wt("wt-merged"))).toBe(true);
    expect(await fixture.run(removeRequest(merged, { tmux: true, allowPanes: ["theirs\t%1", "theirs\t%2"] }), { path: bin })).toMatchObject({ ok: true });
  });

  it("drops the record of a worktree whose directory is gone, and its branch when safe, even when its record went meanwhile", async ({ fixture, repository: { repo } }) => {
    const gone = byName((await scan(fixture, [repo])).worktrees, "wt-gone");
    await fixture.git(repo, "worktree", "prune");
    expect(await fixture.run(removeRequest(gone))).toMatchObject({ ok: true, branch: { name: "gone", outcome: "deleted" } });
    expect(await fixture.git(repo, "branch", "--list", "gone")).toBe("");
  });

  it("refuses a worktree whose branch moved since the scan", async ({ fixture, repository: { repo } }) => {
    const gone = byName((await scan(fixture, [repo])).worktrees, "wt-gone");
    const later = (await fixture.git(repo, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "later")).trim();
    await fixture.git(repo, "update-ref", "refs/heads/gone", later);
    expect(await fixture.run(removeRequest(gone))).toMatchObject({ ok: false, code: "changed", error: "head" });
  });
});

describe.concurrent("worktree cleanup host script: sizes", { timeout: 30_000 }, () => {
  it("measures worktrees with du and says null for one that is gone", async ({ fixture, repository: { wt } }) => {
    const answer = await fixture.run({ op: "sizes", paths: [wt("wt-merged"), wt("wt-gone")] }) as { sizes: Record<string, number | null> };
    expect(answer.sizes[wt("wt-merged")]).toBeGreaterThan(0);
    expect(answer.sizes[wt("wt-gone")]).toBeNull();
  });
});
