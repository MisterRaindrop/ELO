import { chmodSync, existsSync, mkdirSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupFixture, standardRepository, type CleanupFixture } from "./worktree-cleanup-fixture";

type Worktree = Record<string, any>;

let fixture: CleanupFixture;
beforeEach(() => { fixture = cleanupFixture(); });
afterEach(() => fixture.dispose());

function scan(dirs: string[], extra: Record<string, unknown> = {}, path?: string): { worktrees: Worktree[]; [key: string]: any } {
  return fixture.run({ op: "scan", dirs, ...extra }, path ? { path } : {}) as never;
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
      ignored: worktree.ignored?.digest ?? null, missing: worktree.missing, unpushed: worktree.unpushed ?? null, landed: worktree.landed ?? null },
    deleteBranch: true,
    ...extra,
  };
}

// Real git and python3 several times per test: under a full parallel run one can pass 5 seconds.
describe("worktree cleanup host script: scan", { timeout: 30_000 }, () => {
  it("lists every linked worktree once, never the main checkout, with the evidence for each", () => {
    const { repo, wt } = standardRepository(fixture);
    // Two directories of the same repository (the main checkout and a worktree) find it once.
    const answer = scan([repo, wt("wt-merged"), join(fixture.root, "no-such-dir")]);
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

  it("finds a repository through the worktrees under a seed root, and resolves probes on the host", () => {
    const { repo } = standardRepository(fixture);
    const seed = join(fixture.home, ".moshi", "worktrees");
    mkdirSync(seed, { recursive: true });
    fixture.git(repo, "worktree", "add", "-q", "-b", "moshi/abcd", join(seed, "repo-abcd"));
    symlinkSync(join(seed, "repo-abcd"), join(fixture.root, "link"));
    const answer = scan([], { seedRoots: ["~/.moshi/worktrees"], probes: [{ k: "s:1:0", p: join(fixture.root, "link", "src") }, { k: "s:2:0", p: join(fixture.root, "link") }, { k: "bad", p: "relative" }] });
    expect(answer.repos.map((entry: { main: string }) => entry.main)).toEqual([repo]);
    expect(byName(answer.worktrees, "repo-abcd").branch).toBe("moshi/abcd");
    // A missing directory resolves to nothing; a symlink to the worktree resolves into it.
    expect(answer.probes).toEqual({ "s:1:0": null, "s:2:0": join(seed, "repo-abcd"), bad: null });
  });

  it("names a reused default branch's worktree by its unpushed commits, never as landed in itself", () => {
    const { repo } = standardRepository(fixture);
    fixture.git(repo, "checkout", "-q", "-b", "elsewhere");
    fixture.git(repo, "worktree", "add", "-q", join(fixture.root, "wt-main"), "main");
    const wtMain = join(fixture.root, "wt-main");
    fixture.write(join(wtMain, "m.txt"), "m\n");
    fixture.git(wtMain, "add", "m.txt");
    fixture.git(wtMain, "commit", "-qm", "m");
    const worktree = byName(scan([repo]).worktrees, "wt-main");
    expect(worktree).toMatchObject({ branch: "main", unpushed: 1, branchSafe: false });
    // refs/heads/main is the branch itself; origin/main lacks the commit.
    expect(worktree.landed).toBeNull();
  });

  it("lists tmux panes in worktrees from every tmux server of the user, found in the process list, only when asked", () => {
    const { repo, wt } = standardRepository(fixture);
    // No tmux server in the process list and no socket: nothing runs, whether or not tmux is installed.
    expect(scan([repo], { tmux: true }).tmux).toEqual([]);
    const bin = fixture.fakeTmux([
      { session: "theirs", pane: "%1", path: join(wt("wt-merged"), "src") },
      { session: "elsewhere", pane: "%2", path: fixture.home },
    ]);
    mkdirSync(join(wt("wt-merged"), "src"));
    expect(scan([repo], { tmux: true }, bin).tmux).toEqual([{ session: "theirs", pane: "%1", path: join(wt("wt-merged"), "src") }]);
    expect(scan([repo], { tmux: false }, bin).tmux).toEqual([]);
    // Servers on other sockets (tmux -L work, tmux -S /path) are named by their socket, so they never pass for Moshi's.
    const shared = join(fixture.root, "shared.sock");
    fixture.fakeTmux([{ session: "theirs", pane: "%1", path: wt("wt-merged") }], ["tmux new -s main", "tmux -L work new", `/usr/bin/tmux -S ${shared} attach`]);
    expect(scan([repo], { tmux: true }, bin).tmux).toEqual([
      { session: `${shared}:theirs`, pane: `${shared}:%1`, path: wt("wt-merged") },
      { session: "theirs", pane: "%1", path: wt("wt-merged") },
      { session: "work:theirs", pane: "work:%1", path: wt("wt-merged") },
    ]);
  });

  it("says tmux is unknown when a running server cannot be read", () => {
    const { repo } = standardRepository(fixture);
    const bin = fixture.fakeTmux([]);
    writeFileSync(join(bin, "tmux"), "#!/bin/sh\necho 'error connecting to /tmp/tmux-1/default (Permission denied)' >&2\nexit 1\n");
    chmodSync(join(bin, "tmux"), 0o755);
    expect(scan([repo], { tmux: true }, bin).tmux).toBeNull();
    // The process list shows a server, so "no server running" is not believed either.
    writeFileSync(join(bin, "tmux"), "#!/bin/sh\necho 'no server running on /tmp/tmux-1/default' >&2\nexit 1\n");
    expect(scan([repo], { tmux: true }, bin).tmux).toBeNull();
    fixture.fakeTmux([], []);
    expect(scan([repo], { tmux: true }, bin).tmux).toEqual([]);
  });

  it("marks every row it had no time for as unverified, never as clean", () => {
    const { repo } = standardRepository(fixture);
    // The scan stops starting rows 3 seconds before its end: a 5-second budget leaves almost none.
    const answer = fixture.run({ op: "scan", dirs: [repo], seconds: 5 }) as { worktrees: Worktree[]; truncated: boolean };
    const unchecked = answer.worktrees.filter((worktree) => worktree.status?.ok === false);
    expect(answer.truncated || unchecked.length === 0).toBe(true);
    for (const worktree of unchecked) expect(worktree.status).toEqual({ ok: false, error: "timeout" });
  });

  it("answers a bad request with an error, not a traceback", () => {
    expect(fixture.run({ op: "nope" })).toEqual({ v: 1, error: "request" });
    expect(fixture.run({ op: "remove", common: "relative", path: "/x", expect: {} })).toMatchObject({ ok: false, code: "request" });
    expect(fixture.run({ op: "scan", dirs: [], only: "relative" })).toEqual({ v: 1, error: "request" });
  });
});

describe("worktree cleanup host script: remove", { timeout: 30_000 }, () => {
  it("removes a merged worktree, prunes, and deletes its branch because every commit is in main", () => {
    const { repo, wt } = standardRepository(fixture);
    const merged = byName(scan([repo]).worktrees, "wt-merged");
    // No prune: it would also drop the record of wt-gone, which nobody asked to remove.
    expect(fixture.run(removeRequest(merged))).toEqual({ v: 1, ok: true, removed: true, branch: { name: "merged", outcome: "deleted" } });
    expect(existsSync(wt("wt-merged"))).toBe(false);
    expect(fixture.git(repo, "branch", "--list", "merged")).toBe("");
    expect(fixture.git(repo, "worktree", "list")).toContain("wt-gone");
    expect(fixture.git(repo, "worktree", "list")).not.toContain("wt-merged");
  });

  it("drops a gone worktree's record alone, never another gone worktree's", () => {
    const { repo, wt } = standardRepository(fixture);
    fixture.git(repo, "worktree", "add", "-q", "--detach", wt("wt-gone2"));
    fixture.write(join(wt("wt-gone2"), "d.txt"), "d\n");
    fixture.git(wt("wt-gone2"), "add", "d.txt");
    fixture.git(wt("wt-gone2"), "commit", "-qm", "only here");
    renameSync(wt("wt-gone2"), join(fixture.root, "moved-away"));
    const worktrees = scan([repo]).worktrees;
    expect(fixture.run(removeRequest(byName(worktrees, "wt-gone")))).toMatchObject({ ok: true, branch: { name: "gone", outcome: "deleted" } });
    const listed = fixture.git(repo, "worktree", "list");
    expect(listed).not.toContain("wt-gone ");
    // The moved worktree keeps its record (and with it the only name of its commit).
    expect(listed).toContain("wt-gone2");
  });

  it("keeps a branch with commits on no remote, and keeps every branch when asked to", () => {
    const { repo } = standardRepository(fixture);
    const worktrees = scan([repo]).worktrees;
    expect(fixture.run(removeRequest(byName(worktrees, "wt-unpushed")))).toMatchObject({ ok: true, branch: { name: "unpushed", outcome: "kept", reason: "unmerged" } });
    expect(fixture.git(repo, "branch", "--list", "unpushed")).toContain("unpushed");
    expect(fixture.run(removeRequest(byName(worktrees, "wt 中文 空格"), { deleteBranch: false }))).toMatchObject({ ok: true, branch: { name: "feat/空格", outcome: "kept", reason: "option" } });
    expect(fixture.git(repo, "branch", "--list", "feat/*")).toContain("feat/空格");
  });

  it("deletes a pushed branch whose commits are all on the remote", () => {
    const { repo, wt } = standardRepository(fixture);
    fixture.git(wt("wt-unpushed"), "push", "-q", "origin", "unpushed");
    expect(fixture.run(removeRequest(byName(scan([repo]).worktrees, "wt-unpushed")))).toMatchObject({ ok: true, branch: { outcome: "deleted" } });
  });

  it("leaves uncommitted changes to git unless forced, and removes them with --force", () => {
    const { repo, wt } = standardRepository(fixture);
    const dirty = byName(scan([repo]).worktrees, "wt-dirty");
    const refused = fixture.run(removeRequest(dirty));
    expect(refused).toMatchObject({ ok: false, code: "git" });
    expect(String(refused.error)).toContain("modified or untracked");
    expect(existsSync(join(wt("wt-dirty"), "new.txt"))).toBe(true);
    expect(fixture.run(removeRequest(dirty, { force: true }))).toMatchObject({ ok: true });
    expect(existsSync(wt("wt-dirty"))).toBe(false);
  });

  it("refuses an edit that kept the size and put the modification time back", () => {
    const { repo, wt } = standardRepository(fixture);
    const ignored = byName(scan([repo]).worktrees, "wt-ignored");
    const env = join(wt("wt-ignored"), ".env");
    const before = statSync(env);
    fixture.write(env, "SECRET=9\n");
    utimesSync(env, before.atime, before.mtime);
    expect(statSync(env).size).toBe(before.size);
    expect(fixture.run(removeRequest(ignored))).toEqual({ v: 1, ok: false, code: "changed", error: "ignored" });
  });

  it("will not confirm more changed files than its check covers", () => {
    const { repo, wt } = standardRepository(fixture);
    for (let index = 0; index < 12; index += 1) fixture.write(join(wt("wt-merged"), `u${index}.txt`), "x\n");
    const merged = byName(fixture.run({ op: "scan", dirs: [repo], digestLimit: 10 }).worktrees as Worktree[], "wt-merged");
    expect(merged.status).toMatchObject({ ok: true, changes: 12, covered: false });
    expect(fixture.run(removeRequest(merged, { force: true, digestLimit: 10 }))).toMatchObject({ ok: false, code: "too-many" });
    expect(existsSync(join(wt("wt-merged"), "u0.txt"))).toBe(true);
  });

  it("refuses when a file the user was shown changed after they confirmed, not only when the list of files did", () => {
    const { repo, wt } = standardRepository(fixture);
    const worktrees = scan([repo]).worktrees;
    // Same `git status` lines, new content: an edit to a file that was already modified.
    fixture.write(join(wt("wt-dirty"), "a.txt"), "changed again, and longer\n");
    expect(fixture.run(removeRequest(byName(worktrees, "wt-dirty"), { force: true }))).toEqual({ v: 1, ok: false, code: "changed", error: "status" });
    // Same at-risk path, new content.
    fixture.write(join(wt("wt-ignored"), ".env"), "SECRET=2\nMORE=1\n");
    expect(fixture.run(removeRequest(byName(worktrees, "wt-ignored")))).toEqual({ v: 1, ok: false, code: "changed", error: "ignored" });
    expect(existsSync(join(wt("wt-dirty"), "new.txt"))).toBe(true);
    expect(existsSync(join(wt("wt-ignored"), ".env"))).toBe(true);
  });

  it("counts ignored build output the main checkout lacks as at risk; only package-manager directories are regenerable", () => {
    const { repo, wt } = standardRepository(fixture);
    fixture.write(join(wt("wt-merged"), "build", "only-here.bin"), "x\n");
    fixture.write(join(wt("wt-merged"), "node_modules", "pkg", "index.js"), "x\n");
    fixture.write(join(repo, ".gitignore"), ".env\nnode_modules/\nconfig.local\n*.log\nbuild/\n");
    fixture.write(join(wt("wt-merged"), ".gitignore"), ".env\nnode_modules/\nconfig.local\n*.log\nbuild/\n");
    fixture.git(wt("wt-merged"), "update-index", "--assume-unchanged", ".gitignore");
    expect(byName(scan([repo]).worktrees, "wt-merged").ignored).toMatchObject({ count: 1, samples: ["build/"], complete: true });
  });

  it("refuses when another repository sits inside the worktree, even in an ignored directory, but not for its own submodule", () => {
    const { repo, wt } = standardRepository(fixture);
    const worktrees = scan([repo]).worktrees;
    const merged = byName(worktrees, "wt-merged");
    fixture.git(fixture.root, "init", "-q", "-b", "main", join(wt("wt-merged"), "node_modules", "cloned"));
    const refused = fixture.run(removeRequest(merged));
    expect(refused).toMatchObject({ ok: false, code: "nested" });
    expect(String(refused.error)).toContain(join("node_modules", "cloned", ".git"));
    expect(existsSync(join(wt("wt-merged"), "node_modules", "cloned"))).toBe(true);
    expect(fixture.run(removeRequest(byName(worktrees, "wt-sub"), { force: true }))).toMatchObject({ ok: true });
    expect(existsSync(wt("wt-sub"))).toBe(false);
  });

  it("finds a bare repository and a stray git file inside, but lets an ordinary file named .git be", () => {
    const { repo, wt } = standardRepository(fixture);
    const worktrees = scan([repo]).worktrees;
    const bare = join(wt("wt-merged"), "node_modules", "mirror.git");
    fixture.git(fixture.root, "init", "-q", "--bare", bare);
    expect(fixture.run(removeRequest(byName(worktrees, "wt-merged")))).toMatchObject({ ok: false, code: "nested", error: bare });
    // A git file that points into this repository but is not a declared submodule is someone else's checkout.
    fixture.write(join(wt("wt-dirty"), "vendor", "lib", ".git"), `gitdir: ${join(repo, ".git", "modules", "lib")}\n`);
    const dirty = byName(scan([repo]).worktrees, "wt-dirty");
    expect(fixture.run(removeRequest(dirty, { force: true }))).toMatchObject({ ok: false, code: "nested" });
    fixture.write(join(wt("wt-ignored"), "docs", ".git"), "not a git file\n");
    const ignored = byName(scan([repo]).worktrees, "wt-ignored");
    expect(fixture.run(removeRequest(ignored, { force: true }))).toMatchObject({ ok: true });
  });

  it("refuses when the worktree changed after the user confirmed it", () => {
    const { repo, wt } = standardRepository(fixture);
    const worktrees = scan([repo]).worktrees;
    fixture.write(join(wt("wt-merged"), "late.txt"), "late\n");
    expect(fixture.run(removeRequest(byName(worktrees, "wt-merged"), { force: true }))).toEqual({ v: 1, ok: false, code: "changed", error: "status" });
    // An ignored file that was a copy of the main checkout's no longer is: git status says nothing, the check does.
    fixture.write(join(wt("wt-ignored"), "config.local"), "edited\n");
    expect(fixture.run(removeRequest(byName(worktrees, "wt-ignored")))).toEqual({ v: 1, ok: false, code: "changed", error: "ignored" });
    fixture.write(join(wt("wt-unpushed"), "d.txt"), "d\n");
    fixture.git(wt("wt-unpushed"), "add", "d.txt");
    fixture.git(wt("wt-unpushed"), "commit", "-qm", "d");
    expect(fixture.run(removeRequest(byName(worktrees, "wt-unpushed")))).toEqual({ v: 1, ok: false, code: "changed", error: "head" });
    for (const name of ["wt-merged", "wt-ignored", "wt-unpushed"]) expect(existsSync(wt(name))).toBe(true);
  });

  it("refuses a checkout if its commits become unpushed after confirmation", () => {
    const { repo, wt } = standardRepository(fixture);
    const head = fixture.git(wt("wt-unpushed"), "rev-parse", "HEAD").trim();
    fixture.git(repo, "update-ref", "refs/remotes/origin/topic", head);
    const candidate = byName(scan([repo]).worktrees, "wt-unpushed");
    expect(candidate.unpushed).toBe(0);

    fixture.git(repo, "update-ref", "-d", "refs/remotes/origin/topic");
    expect(fixture.run(removeRequest(candidate))).toMatchObject({ ok: false, code: "changed", error: "unpushed" });
    expect(existsSync(candidate.path)).toBe(true);
  });

  it("never removes the main checkout, a locked worktree or one with another worktree inside", () => {
    const { repo, wt } = standardRepository(fixture);
    const worktrees = scan([repo]).worktrees;
    const merged = byName(worktrees, "wt-merged");
    expect(fixture.run({ ...removeRequest(merged), path: repo, expect: { head: merged.head, branch: "main", status: merged.status.digest, ignored: merged.ignored.digest, missing: false } })).toMatchObject({ ok: false, code: "main" });
    expect(fixture.run(removeRequest(byName(worktrees, "wt-locked")))).toMatchObject({ ok: false, code: "locked" });
    expect(fixture.run(removeRequest(byName(worktrees, "wt-outer"), { force: true }))).toMatchObject({ ok: false, code: "nested" });
    // Another repository's worktree inside counts too, through the paths Moshi passes.
    expect(fixture.run(removeRequest(merged, { others: [join(wt("wt-merged"), "deep", "x")] }))).toMatchObject({ ok: false, code: "nested" });
    expect(existsSync(repo)).toBe(true);
    for (const name of ["wt-merged", "wt-locked", "wt-outer"]) expect(existsSync(wt(name))).toBe(true);
  });

  it("never removes a worktree above the home directory, or one replaced by a symlink", () => {
    const { repo, wt } = standardRepository(fixture);
    const home = join(wt("wt-merged"), "home");
    mkdirSync(home);
    const scanned = fixture.run({ op: "scan", dirs: [repo] }, { home }) as { worktrees: Worktree[] };
    const merged = byName(scanned.worktrees, "wt-merged");
    expect(merged.protected).toBe(true);
    expect(byName(scanned.worktrees, "wt-dirty").protected).toBe(false);
    expect(fixture.run(removeRequest(merged, { force: true }), { home })).toMatchObject({ ok: false, code: "protected" });
    const dirty = byName(scan([repo]).worktrees, "wt-unpushed");
    renameSync(wt("wt-unpushed"), join(fixture.root, "moved"));
    symlinkSync(join(fixture.root, "moved"), wt("wt-unpushed"));
    expect(byName(scan([repo]).worktrees, "wt-unpushed").protected).toBe(true);
    expect(fixture.run(removeRequest(dirty))).toMatchObject({ ok: false, code: "protected" });
    expect(existsSync(join(fixture.root, "moved", "c.txt"))).toBe(true);
    expect(existsSync(join(home))).toBe(true);
  });

  it("refuses a worktree with a tmux pane the user did not see, and goes ahead for one they did", () => {
    const { repo, wt } = standardRepository(fixture);
    const merged = byName(scan([repo]).worktrees, "wt-merged");
    const bin = fixture.fakeTmux([{ session: "theirs", pane: "%1", path: wt("wt-merged") }, { session: "theirs", pane: "%2", path: wt("wt-merged") }]);
    expect(fixture.run(removeRequest(merged, { tmux: true }), { path: bin })).toMatchObject({ ok: false, code: "running" });
    // A second pane of a session the user saw is not one they saw.
    expect(fixture.run(removeRequest(merged, { tmux: true, allowPanes: ["theirs\t%1"] }), { path: bin })).toMatchObject({ ok: false, code: "running" });
    expect(existsSync(wt("wt-merged"))).toBe(true);
    expect(fixture.run(removeRequest(merged, { tmux: true, allowPanes: ["theirs\t%1", "theirs\t%2"] }), { path: bin })).toMatchObject({ ok: true });
  });

  it("drops the record of a worktree whose directory is gone, and its branch when safe, even when its record went meanwhile", () => {
    const { repo } = standardRepository(fixture);
    const gone = byName(scan([repo]).worktrees, "wt-gone");
    fixture.git(repo, "worktree", "prune");
    expect(fixture.run(removeRequest(gone))).toMatchObject({ ok: true, branch: { name: "gone", outcome: "deleted" } });
    expect(fixture.git(repo, "branch", "--list", "gone")).toBe("");
  });

  it("refuses a worktree whose branch moved since the scan", () => {
    const { repo } = standardRepository(fixture);
    const gone = byName(scan([repo]).worktrees, "wt-gone");
    const later = fixture.git(repo, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "later").trim();
    fixture.git(repo, "update-ref", "refs/heads/gone", later);
    expect(fixture.run(removeRequest(gone))).toMatchObject({ ok: false, code: "changed", error: "head" });
  });
});

describe("worktree cleanup host script: sizes", { timeout: 30_000 }, () => {
  it("measures worktrees with du and says null for one that is gone", () => {
    const { wt } = standardRepository(fixture);
    const answer = fixture.run({ op: "sizes", paths: [wt("wt-merged"), wt("wt-gone")] }) as { sizes: Record<string, number | null> };
    expect(answer.sizes[wt("wt-merged")]).toBeGreaterThan(0);
    expect(answer.sizes[wt("wt-gone")]).toBeNull();
  });
});
