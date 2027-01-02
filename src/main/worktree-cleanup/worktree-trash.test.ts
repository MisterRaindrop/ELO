import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it as plain, vi } from "vitest";
import type { AppSnapshot, HostRecord } from "../../shared/contracts";
import { CoreDatabase } from "../core/database";
import type { RemoteCommandOptions, RemoteCommandRunner } from "../remote";
import { cleanupTest as it, runPython, type CleanupFixture } from "./worktree-cleanup-fixture";
import { WorktreeCleanupJobStore } from "./worktree-cleanup-job-store";
import { WorktreeCleanupJobs } from "./worktree-cleanup-jobs";
import { WorktreeCleanupService } from "./worktree-cleanup-service";
import { worktreeCleanupScript } from "./worktree-cleanup-script";
import { WorktreeCleanupStore } from "./worktree-cleanup-store";
import { WorktreeTrash } from "./worktree-trash";
import { WorktreeDeletionSetting } from "../worktrees/worktree-switches";

type Answer = Record<string, any>;
/** The last git command before the worktree is moved. */
const LAST = "ls-files --stage";
const IN_TRASH = "/pending/* status";

/** One removal by way of the trash, as the service asks the host script for it. */
async function removal(fixture: CleanupFixture, repo: string, path: string, extra: Answer = {}) {
  const { worktrees } = await fixture.run({ op: "scan", dirs: [repo] }) as { worktrees: Answer[] };
  const row = worktrees.find((worktree) => worktree.path === path)!;
  const trash = { root: join(fixture.root, "trash"), id: randomUUID() };
  const common = { common: row.common, path, trash };
  const pending = join(trash.root, "pending", trash.id);
  const ready = join(trash.root, "ready", trash.id);
  const request = {
    op: "remove", seconds: 300, ...common, deleteBranch: true,
    expect: {
      head: row.head, branch: row.branch ?? null, status: row.status.digest, ignored: row.ignored.digest, missing: false, unpushed: row.unpushed,
      landed: row.landed ?? null, detachedCommits: row.detachedCommits ?? null, submodules: row.submodules,
    },
    ...extra,
  };
  return {
    pending, ready, trash,
    remove: (bin?: string): Promise<Answer> => fixture.run(request, bin ? { path: bin } : {}),
    /** With something else happening right before a line of the script. */
    removeWith: async (line: string, shell: string): Promise<Answer> => {
      expect(worktreeCleanupScript.split(`\n${line}`)).toHaveLength(2);
      const script = worktreeCleanupScript.replace(`\n${line}`, () => `\n${/^ */u.exec(line)![0]}subprocess.run(${JSON.stringify(shell)},shell=True,check=True,stdout=subprocess.DEVNULL)\n${line}`);
      const { stdout } = await runPython(["-I", "-B", "-c", script], JSON.stringify({ v: 1, ...request }), fixture.home, fixture.env);
      return JSON.parse(stdout) as Answer;
    },
    settle: (): Promise<Answer> => fixture.run({ op: "settle", ...common, record: row.record, branch: row.branch ?? null, deleteBranch: true }),
    empty: (): Promise<Answer> => fixture.run({ op: "gc", trash }),
    record: async (at = path) => (await fixture.git(repo, "worktree", "list", "--porcelain")).split("\n\n").find((entry) => entry.startsWith(`worktree ${at}\n`)),
  };
}

/** A `git` that does something of its own, once, right before or after the first command that matches. */
function gitThat(fixture: CleanupFixture, pattern: string, step: { before?: string; after?: string }): string {
  const bin = join(fixture.root, `git-${randomUUID()}`);
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!/bin/sh
PATH=\${PATH#*:}
case "$*" in *${pattern.replaceAll(" ", "\\ ")}*)
  if mkdir "${bin}/done" 2>/dev/null; then
    ${step.before ?? ":"}
    git "$@"; rc=$?
    ${step.after ?? ":"}
    exit $rc
  fi ;;
esac
exec git "$@"
`);
  chmodSync(join(bin, "git"), 0o755);
  return bin;
}
const KILL = "kill -9 $PPID; exit 1";

describe.concurrent("a worktree removed by way of the trash", { timeout: 30_000 }, () => {
  it("is gone from its place and from git at once, and its files after", async ({ fixture, repository: { repo, wt } }) => {
    const { remove, settle, empty, ready, record, trash } = await removal(fixture, repo, wt("wt-ignored"));
    expect(await remove()).toMatchObject({ ok: true, moved: true, branch: { name: "ignored", outcome: "deleted" }, stages: { move: expect.any(Number), verify: expect.any(Number), gitRemove: expect.any(Number) } });
    expect(existsSync(wt("wt-ignored"))).toBe(false);
    expect(await record()).toBeUndefined();
    expect(readFileSync(join(ready, ".env"), "utf8")).toBe("SECRET=1\n");
    expect(lstatSync(trash.root).mode & 0o777).toBe(0o700);
    // The records of other worktrees whose directories are missing are not this one's business.
    expect(await fixture.git(repo, "worktree", "list")).toContain("wt-gone");
    expect(await settle()).toMatchObject({ ok: true, removed: true, moved: true });

    expect(await empty()).toMatchObject({ ok: true, done: true });
    expect(readdirSync(trash.root, { recursive: true }).sort()).toEqual(["pending", "ready"]);
    expect(await empty()).toMatchObject({ ok: true, done: true });
  });

  it("keeps to the confirmation as ever, and is not moved when it is not met", async ({ fixture, repository: { repo, wt } }) => {
    const { remove, trash, record } = await removal(fixture, repo, wt("wt-dirty"));
    writeFileSync(join(wt("wt-dirty"), "new.txt"), "newer\n");
    expect(await remove()).toMatchObject({ ok: false, code: "changed", error: "status" });
    expect(existsSync(trash.root)).toBe(false);
    expect(await record()).not.toContain("locked");
  });

  // What a walk of minutes leaves room for: it is there only when the files are looked at again.
  for (const [what, during, change, answer] of [
    ["a file saved", LAST, 'echo late > "$WT/late.txt"', { code: "changed", error: "status" }],
    ["a repository created", LAST, 'git init -q "$WT/node_modules/@scope/pkg"', { code: "nested" }],
    ["a commit made", LAST, 'git -C "$WT" commit -q --allow-empty -m late', { code: "changed", error: "head" }],
    ["a file saved by a process that was in it", IN_TRASH, 'for moved in "$TRASH"/pending/*; do echo late > "$moved/late.txt"; done', { code: "changed", error: "status" }],
  ] as const) {
    it(`is put back with ${what} while it was being removed`, async ({ fixture, repository: { repo, wt } }) => {
      const path = wt("wt-ignored");
      const { remove, trash, record } = await removal(fixture, repo, path);
      const result = await remove(gitThat(fixture, during, { before: change.replaceAll("$WT", path).replaceAll("$TRASH", trash.root) }));
      expect(result).toMatchObject({ ok: false, ...answer });
      if (answer.code === "nested") expect(result.error).toBe(join(path, "node_modules", "@scope", "pkg", ".git"));
      expect(readFileSync(join(path, ".env"), "utf8")).toBe("SECRET=1\n");
      expect(await fixture.git(path, "branch", "--show-current")).toBe("ignored\n");
      expect(await record()).not.toContain("locked");
      expect(readdirSync(trash.root, { recursive: true }).sort()).toEqual(["pending", "ready"]);
    });
  }

  const MOVE = "        os.rename(path,trash.pending)";

  it("does not take another worktree that came to its place for it, also with force", async ({ fixture, repository: { repo, wt } }) => {
    const path = wt("wt-merged");
    const swap = `mv "${path}" "${path}-aside"; git -C "${repo}" worktree repair "${path}-aside"; git -C "${repo}" worktree add -qb two "${path}"; echo mine > "${path}/new"`;
    for (const line of [MOVE, "        if not trash.lock(): trash.drop()", "    if DEADLINE-time.time()<90 or has_submodules"]) {
      const { removeWith, trash, record } = await removal(fixture, repo, path, { force: true });
      expect(await removeWith(line, swap), line).toMatchObject({ ok: false, code: "changed" });
      expect(readFileSync(join(path, "new"), "utf8")).toBe("mine\n");
      expect(await fixture.git(path, "branch", "--show-current")).toBe("two\n");
      expect(await record()).not.toContain("locked");
      expect(await record(`${path}-aside`)).not.toContain("locked");
      expect(readdirSync(trash.root)).toEqual(["pending", "ready"]);
      await fixture.git(repo, "worktree", "remove", "--force", path);
      await fixture.git(repo, "worktree", "move", `${path}-aside`, path);
      await fixture.git(repo, "branch", "-D", "two");
    }
  });

  it("is not deleted in place instead when somebody locks it or it cannot be told any more", async ({ fixture, repository: { repo, wt } }) => {
    const path = wt("wt-dirty");
    const { remove, removeWith, record, trash } = await removal(fixture, repo, path, { force: true });
    expect(await remove(gitThat(fixture, LAST, { after: `git -C "${repo}" worktree lock --reason theirs "${path}"` }))).toMatchObject({ ok: false, code: "locked" });
    expect(await record()).toContain("locked theirs");
    await fixture.git(repo, "worktree", "unlock", path);
    expect(await removeWith(MOVE, `mv "${path}" "${path}-aside"`)).toMatchObject({ ok: false, code: "changed", error: "worktree" });
    await fixture.git(repo, "worktree", "repair", `${path}-aside`);
    expect(await record(`${path}-aside`)).not.toContain("locked");
    expect(readdirSync(trash.root)).toEqual(["pending", "ready"]);
  });

  for (const [what, pattern, put] of [
    ["a directory made", IN_TRASH, 'mkdir "$WT"'],
    ["a copy of itself put", IN_TRASH, 'cp -R "$TRASH"/pending/* "$WT"'],
    ["a copy of itself put at the last moment", "worktree remove", 'cp -R "$TRASH"/ready/* "$WT"'],
  ] as const) {
    it(`leaves alone ${what} in its old place`, async ({ fixture, repository: { repo, wt } }) => {
      const path = wt("wt-ignored");
      const { remove, settle, empty, trash } = await removal(fixture, repo, path);
      expect(await remove(gitThat(fixture, pattern, { before: `${put.replaceAll("$WT", path).replaceAll("$TRASH", trash.root)}; echo other > "${path}/debug.log"` }))).toMatchObject({ ok: true, moved: true });
      expect(await settle()).toMatchObject({ moved: true });
      expect(await empty()).toMatchObject({ done: true });
      expect(readFileSync(join(path, "debug.log"), "utf8")).toBe("other\n");
    });
  }

  it("stays in the trash, a checkout as before, when it is not what was confirmed and its place is taken", async ({ fixture, repository: { repo, wt } }) => {
    const path = wt("wt-ignored");
    const { remove, settle, empty, pending, record } = await removal(fixture, repo, path);
    expect(await remove(gitThat(fixture, IN_TRASH, { before: `mkdir "${path}"; echo late > "${pending}/late.txt"` }))).toMatchObject({ ok: false, code: "quarantined", error: pending });
    for (const look of [settle, empty, settle]) {
      expect(await look()).toMatchObject({ ok: false });
      expect(readdirSync(path)).toEqual([]);
      expect(await fixture.git(pending, "status", "--porcelain", "--branch")).toBe("## ignored\n?? late.txt\n");
      expect(await record(pending)).toContain("locked moshi-cleanup:");
    }
  });

  it("keeps its journal until it is back with git's record as it was", async ({ fixture, repository: { repo, wt } }) => {
    const path = wt("wt-ignored");
    const admin = join(repo, ".git", "worktrees", "wt-ignored");
    const { remove, settle, pending, record } = await removal(fixture, repo, path);
    await expect(remove(gitThat(fixture, IN_TRASH, { before: `echo late > "${pending}/late.txt"; chmod 555 "${admin}"` }))).rejects.toThrow("Permission denied");
    expect(existsSync(join(path, "late.txt"))).toBe(true);
    chmodSync(admin, 0o755);
    expect(await settle()).toMatchObject({ ok: true, restored: true });
    expect(await record()).not.toContain("locked");
    expect(await fixture.git(path, "status", "--porcelain")).toBe("?? late.txt\n");
  });

  // Killed at every step: the next look finds it where it was, or gone with all of it checked.
  for (const [step, pattern, moment, end] of [
    ["moved", IN_TRASH, "before", "back"],
    ["checked", "worktree remove", "before", "gone"],
    ["dropped by git", "worktree remove", "after", "gone"],
    ["moved on", "update-ref", "before", "gone"],
  ] as const) {
    it(`is ${end === "back" ? "back in its place" : "gone"} after the process died with it ${step}`, async ({ fixture, repository: { repo, wt } }) => {
      const path = wt("wt-ignored");
      const { remove, settle, empty, ready, trash, record } = await removal(fixture, repo, path);
      await expect(remove(gitThat(fixture, pattern, { [moment]: KILL }))).rejects.toThrow();
      if (end === "back" || step === "checked") {
        expect(await empty()).toMatchObject({ ok: false, code: "gc" });
        expect(readdirSync(trash.root, { recursive: true }).filter((name) => String(name).endsWith(".env"))).toHaveLength(1);
      }
      const answer = await settle();
      if (end === "back") {
        expect(answer).toMatchObject({ ok: true, removed: false, restored: true });
        expect(readFileSync(join(path, ".env"), "utf8")).toBe("SECRET=1\n");
        expect(await fixture.git(path, "status", "--porcelain")).toBe("");
        expect(await record()).not.toContain("locked");
        expect(readdirSync(trash.root)).toEqual(["pending", "ready"]);
        expect(await settle()).toMatchObject({ ok: true, removed: false, listed: true });
      } else {
        expect(answer).toMatchObject({ ok: true, removed: true, moved: true, branch: { outcome: "kept", reason: "interrupted" } });
        expect(await record()).toBeUndefined();
        expect(existsSync(ready)).toBe(true);
        expect(await empty()).toMatchObject({ ok: true, done: true });
      }
      expect(await fixture.git(repo, "branch", "--list", "ignored")).toContain("ignored");
    });
  }

  it("is not touched while the process at work on it, or its last git command, still runs", async ({ fixture, repository: { repo, wt } }) => {
    const { remove, settle, ready } = await removal(fixture, repo, wt("wt-merged"));
    const marker = join(fixture.root, "asked");
    const removing = remove(gitThat(fixture, "worktree remove", { before: `touch "${marker}"; kill -9 $PPID; sleep 2` })).catch(() => "killed");
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), 20_000);
    expect(await removing).toBe("killed");
    expect(await settle()).toEqual({ v: 1, ok: true, busy: true });
    await vi.waitFor(async () => expect(await settle()).toMatchObject({ removed: true, moved: true }), 20_000);
    expect(existsSync(ready)).toBe(true);
  });

  it("is deleted in place with submodules, a relative link to git, or a trash that is not this user's alone", async ({ fixture, repository: { repo, wt } }) => {
    await fixture.git(wt("wt-sub"), "submodule", "deinit", "-q", "-f", "sub");
    const sub = await removal(fixture, repo, wt("wt-sub"), { force: true });
    expect(await sub.remove()).toMatchObject({ ok: true });
    await fixture.git(wt("wt-unpushed"), "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},link`);
    await fixture.git(wt("wt-unpushed"), "commit", "-q", "-m", "link");
    mkdirSync(join(wt("wt-unpushed"), "link"));
    expect(await (await removal(fixture, repo, wt("wt-unpushed"))).remove()).toMatchObject({ ok: true });
    expect(existsSync(wt("wt-unpushed"))).toBe(false);
    expect(existsSync(sub.trash.root)).toBe(false);

    writeFileSync(join(wt("wt-merged"), ".git"), "gitdir: ../repo/.git/worktrees/wt-merged\n");
    const relative = await removal(fixture, repo, wt("wt-merged"));
    const ended = await relative.remove();
    expect(ended).toMatchObject({ ok: true });
    expect(ended).not.toHaveProperty("moved");

    const open = await removal(fixture, repo, wt("wt-ignored"));
    mkdirSync(open.trash.root, { recursive: true });
    chmodSync(open.trash.root, 0o755);
    expect(await open.remove()).not.toHaveProperty("moved");
    expect(existsSync(wt("wt-ignored"))).toBe(false);
    rmSync(open.trash.root, { recursive: true });

    symlinkSync(fixture.home, open.trash.root);
    const linked = await removal(fixture, repo, wt("wt 中文 空格"));
    expect(await linked.remove()).not.toHaveProperty("moved");
    expect(readdirSync(fixture.home)).toEqual([]);
  });
});

describe.concurrent("emptying the trash", { timeout: 30_000 }, () => {
  /** What is in the trash, as a removal that is over leaves it. */
  const waiting = (fixture: CleanupFixture, notes = ["verified"], facts: Answer = {}) => {
    const trash = { root: join(fixture.root, "trash"), id: randomUUID() };
    const ready = join(trash.root, "ready", trash.id);
    mkdirSync(ready, { recursive: true });
    const journal = { common: "/gone/.git", path: "/gone/wt", admin: "/gone/.git/worktrees/wt", record: 1, checkout: lstatSync(ready).ino, ...facts };
    writeFileSync(join(trash.root, `${trash.id}.journal`), [JSON.stringify(journal), ...notes].map((line) => `${line}\n`).join(""));
    return { trash, ready, empty: () => fixture.run({ op: "gc", trash }) };
  };

  it("deletes directories it may not write to and deeper than any path, and nothing a link points to", async ({ fixture }) => {
    const { trash, ready, empty } = waiting(fixture);
    fixture.write(join(fixture.home, "mine", "file"), "mine\n");
    symlinkSync(join(fixture.home, "mine"), join(ready, "link"));
    fixture.write(join(ready, "locked", "in", "file"), "x\n");
    symlinkSync(join(fixture.home, "mine"), join(ready, "locked", "link"));
    chmodSync(join(ready, "locked", "in"), 0o555);
    chmodSync(join(ready, "locked"), 0o000);
    await runPython(["-c", "import os,sys\nos.chdir(sys.argv[1])\nfor _ in range(1500): os.mkdir('deep'); open('f','w').close(); os.chdir('deep')", ready], undefined, fixture.home, fixture.env);
    expect(await empty()).toEqual({ v: 1, ok: true, done: true });
    expect(readdirSync(trash.root, { recursive: true })).toEqual(["ready"]);
    expect(readFileSync(join(fixture.home, "mine", "file"), "utf8")).toBe("mine\n");
  });

  it("deletes all it can when something in it cannot be deleted, and says so", async ({ fixture }) => {
    const { ready, empty } = waiting(fixture);
    for (const name of ["a", "b", "c"]) fixture.write(join(ready, name, "x", "file"), "x\n");
    // `ready` itself not writable: what is left is the emptied directory.
    chmodSync(join(ready, ".."), 0o500);
    expect(await empty()).toMatchObject({ ok: false, code: "gc", error: "Permission denied" });
    expect(readdirSync(ready)).toEqual([]);
    chmodSync(join(ready, ".."), 0o700);
    expect(await empty()).toMatchObject({ done: true });
  });

  it("deletes nothing whose removal is not over, or that no removal put there", async ({ fixture }) => {
    for (const [notes, facts, error] of [
      [[], {}, "not over"],
      [["verified", "quarantined"], {}, "not over"],
      [["verified"], { admin: fixture.home, record: lstatSync(fixture.home).ino }, "not over"],
      [["verified"], { checkout: 1 }, "another directory"],
    ] as const) {
      const { ready, empty } = waiting(fixture, [...notes], facts);
      fixture.write(join(ready, "file"), "x\n");
      expect(await empty()).toMatchObject({ ok: false, error });
      expect(existsSync(join(ready, "file"))).toBe(true);
    }
    const { trash, ready, empty } = waiting(fixture);
    rmSync(join(trash.root, `${trash.id}.journal`));
    expect(await empty()).toMatchObject({ ok: false, error: "no journal" });
    expect(existsSync(ready)).toBe(true);
    for (const id of ["../../home", "", `${trash.id}/..`]) expect(await fixture.run({ op: "gc", trash: { ...trash, id } })).toMatchObject({ ok: false, code: "request" });
  });
});

const host: HostRecord = {
  id: "h1", displayName: "This Mac", address: "localhost", sshPort: 22, username: "me", authKind: "ssh-agent",
  preferredTransport: "ssh", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z",
};

describe("WorktreeTrash", () => {
  const trashOver = (answer: (id: string) => object | Promise<object>, core = new CoreDatabase(":memory:")) => {
    const asked: string[] = [];
    const runner: RemoteCommandRunner = {
      run: async (_host: HostRecord, _argv: readonly string[], options: RemoteCommandOptions = {}) => {
        const { id } = (JSON.parse(options.stdin ?? "{}") as { trash: { id: string } }).trash;
        asked.push(id);
        return { stdout: JSON.stringify({ v: 1, ...await answer(id) }), stderr: "", exitCode: 0 };
      },
    };
    const trash = new WorktreeTrash({ core, root: "/data/trash", managed: [], enabled: () => true, runner, host });
    const rows = () => core.db.prepare("SELECT id, state, attempts, last_error FROM worktree_trash ORDER BY rowid").all() as Answer[];
    return { trash, asked, rows, core };
  };

  plain("deletes one at a time, goes on where a run stopped, and carries on after a restart", async () => {
    let running = 0;
    const left = new Map([["a", 2]]);
    const { trash, asked, rows, core } = trashOver(async (id) => {
      expect(++running).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running--;
      left.set(id, (left.get(id) ?? 0) - 1);
      return { ok: true, done: left.get(id)! < 0 };
    });
    trash.add("a");
    trash.add("b");
    await trash.empty();
    expect(asked).toEqual(["a", "a", "b", "a"]);
    expect(rows()).toEqual([]);

    const stopped = trashOver(() => ({ ok: true, done: true }), core);
    stopped.trash.stop();
    core.db.prepare("INSERT INTO worktree_trash (id, state, updated_at) VALUES ('c', 'gc_ready', 1), ('d', 'quarantined', 1)").run();
    await stopped.trash.empty();
    expect(stopped.asked).toEqual([]);
    const next = trashOver(() => ({ ok: true, done: true }), core);
    await next.trash.empty();
    expect(next.asked).toEqual(["c"]);
    expect(next.rows()).toMatchObject([{ id: "d" }]);
    next.trash.stop();
  });

  plain("leaves alone what fails five times, without holding up the others, and waits for one still at work", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { trash, asked, rows } = trashOver((id) => id === "bad" ? { ok: false, code: "gc", error: "Permission denied" } : { ok: true, ...(id === "busy" ? { busy: true } : { done: true }) });
    trash.add("bad");
    trash.add("busy");
    trash.add("good");
    for (let round = 0; round < 7; round++) await trash.empty();
    expect(asked.filter((id) => id === "good")).toHaveLength(1);
    expect(asked.filter((id) => id === "bad")).toHaveLength(5);
    expect(rows()).toMatchObject([{ id: "bad", state: "quarantined", attempts: 5, last_error: "Permission denied" }, { id: "busy", state: "gc_ready", attempts: 0 }]);
    trash.stop();
    warn.mockRestore();
  });

  plain("fails quietly when the database is closed or locked under it", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const quitting = trashOver(() => ({ ok: true, done: true }));
    const resumed = quitting.trash.resume();
    quitting.trash.stop();
    quitting.core.close();
    await expect(resumed).resolves.toBeUndefined();
    const locked = trashOver(() => ({ ok: true, done: true }));
    locked.core.close();
    await expect(locked.trash.empty()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });
});

describe.concurrent("WorktreeCleanupService with the trash", { timeout: 30_000 }, () => {
  /** The real service, jobs and script on this Mac; `git` is the one the removal finds first. */
  function app(fixture: CleanupFixture, { enabled = true, managed = [fixture.root], core = new CoreDatabase(":memory:"), deletion = undefined as WorktreeDeletionSetting | undefined } = {}) {
    const git: { bin?: string } = {};
    const snapshot: AppSnapshot = { tasks: [], stages: [], language: "zh-CN", hosts: [{ host, runtimeState: "online", sessions: [] }] };
    const runner: RemoteCommandRunner = {
      run: async (_host: HostRecord, argv: readonly string[], options: RemoteCommandOptions = {}) => {
        const { stdout, stderr } = await runPython(argv.slice(1), options.stdin, fixture.home, { ...fixture.env, ...(git.bin ? { PATH: `${git.bin}:${fixture.env.PATH}` } : {}) });
        return { stdout, stderr, exitCode: 0 };
      },
    };
    const trash = new WorktreeTrash({ core, root: join(fixture.root, "trash"), managed, enabled: () => deletion ? deletion.get() === "fast" : enabled, runner, host });
    const service = new WorktreeCleanupService({
      store: new WorktreeCleanupStore({ dataDirectory: join(fixture.root, "data") }), runner, trash,
      host: async () => host, snapshot: () => snapshot, chats: async () => [], isLocal: () => true, seedRoots: [],
    });
    const jobs = new WorktreeCleanupJobs({
      service, store: new WorktreeCleanupJobStore(core), host: async () => host, isLocal: () => true, localHostId: () => "h1", forgetChat: async () => undefined,
      background: () => deletion?.get() !== "wait",
    });
    /** As the window asks for it. */
    const remove = async (repo: string, name: string) => {
      const row = (await service.scan({ hostId: "h1", directories: [repo] })).candidates.find((candidate) => candidate.name === name)!;
      return jobs.remove({ id: row.id, token: row.token, acknowledged: true, deleteBranch: true }, { endSession: async () => undefined, closeChat: async () => undefined });
    };
    const start = async (repo: string, name: string) => {
      await remove(repo, name);
      await vi.waitFor(() => expect(jobs.active).toBe(0), 20_000);
      return jobs.list().at(-1)!;
    };
    const waiting = () => core.db.prepare("SELECT id, state FROM worktree_trash").all();
    return { core, git, jobs, trash, remove, start, waiting };
  }

  it("removes worktrees through it only where Moshi keeps them, and only when switched on", async ({ fixture, repository: { repo, wt } }) => {
    const on = app(fixture);
    expect(await on.start(repo, "wt-ignored")).toMatchObject({ state: "completed", result: { ok: true, branch: { outcome: "deleted" } } });
    expect(readdirSync(join(fixture.root, "trash"))).toContain("ready");
    await vi.waitFor(() => expect(on.waiting()).toEqual([]), 20_000);
    expect(readdirSync(join(fixture.root, "trash", "ready"))).toEqual([]);
    rmSync(join(fixture.root, "trash"), { recursive: true });

    expect(await app(fixture, { enabled: false }).start(repo, "wt-merged")).toMatchObject({ state: "completed" });
    expect(await app(fixture, { managed: [repo, join(fixture.root, "elsewhere")] }).start(repo, "wt-unpushed")).toMatchObject({ state: "completed" });
    expect(existsSync(wt("wt-unpushed"))).toBe(false);
    expect(existsSync(join(fixture.root, "trash"))).toBe(false);
  });

  it("goes the way chosen in 设置 from the next deletion on, read-only directories included", async ({ fixture, repository: { repo, wt } }) => {
    const core = new CoreDatabase(":memory:");
    const deletion = new WorktreeDeletionSetting(core);
    const { jobs, remove, waiting } = app(fixture, { core, deletion });
    const trash = join(fixture.root, "trash");
    for (const [mode, name] of [["wait", "wt-merged"], ["background", "wt-unpushed"], ["fast", "wt-ignored"]] as const) {
      fixture.write(join(wt(name), "node_modules", "cached", "file.js"), "x\n");
      chmodSync(join(wt(name), "node_modules", "cached"), 0o555);
      deletion.set({ mode });
      const answer = await remove(repo, name);
      if (mode === "wait") {
        expect(answer).toMatchObject({ ok: true });
        expect(existsSync(wt(name))).toBe(false);
      } else {
        expect(answer).toMatchObject({ accepted: true });
        await vi.waitFor(() => expect(jobs.list().at(-1)).toMatchObject({ name, state: "completed", result: { ok: true } }), 20_000);
      }
      expect(existsSync(wt(name)), name).toBe(false);
      // Only the last one went by way of the trash.
      expect(existsSync(trash)).toBe(mode === "fast");
    }
    await vi.waitFor(() => expect(waiting()).toEqual([]), 20_000);
    expect(readdirSync(join(trash, "ready"))).toEqual([]);
  });

  it("finds out after a crash whether it was removed, and deletes the files only then", async ({ fixture, repository: { repo, wt } }) => {
    const { git, start, waiting } = app(fixture);
    git.bin = gitThat(fixture, IN_TRASH, { before: KILL });
    expect(await start(repo, "wt-ignored")).toMatchObject({ state: "failed", result: { error: expect.stringContaining("还在原来的位置") } });
    expect(readFileSync(join(wt("wt-ignored"), ".env"), "utf8")).toBe("SECRET=1\n");
    expect(waiting()).toEqual([]);

    git.bin = gitThat(fixture, "worktree remove", { after: KILL });
    expect(await start(repo, "wt-ignored")).toMatchObject({ state: "completed", result: { ok: true, branch: { outcome: "kept" } } });
    await vi.waitFor(() => expect(waiting()).toEqual([]), 20_000);
    expect(readdirSync(join(fixture.root, "trash", "ready"))).toEqual([]);

    git.bin = gitThat(fixture, IN_TRASH, { before: `mkdir "${wt("wt-merged")}"; for moved in "${fixture.root}"/trash/pending/*; do echo late > "$moved/late.txt"; done` });
    const stuck = await start(repo, "wt-merged");
    expect(stuck).toMatchObject({ state: "failed" });
    const [id] = readdirSync(join(fixture.root, "trash", "pending"));
    expect(stuck.result!.error).toContain(join(fixture.root, "trash", "pending", id!));
    expect(existsSync(join(fixture.root, "trash", "pending", id!, "a.txt"))).toBe(true);
  });
});
