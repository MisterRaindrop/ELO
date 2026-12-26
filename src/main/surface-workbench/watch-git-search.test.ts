import fs from "node:fs";
import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INLINE_AI_PROVIDER_META, INLINE_AI_PROVIDERS } from "../../shared/code-editor-settings";
import type { SurfaceGitCommitOpRequest } from "../../shared/surface-workbench";
import { git, LocalHostRunner, makeScratch, testHost as host } from "../workbench/git-actions/git-actions-test-support";
import type { RemoteCommandRunner } from "../providers/ccmux/ssh-runner";
import { CodeSearchService } from "./CodeSearchService";
import { computeNativePreviewBounds, detectSnapEdge } from "./CodeSnapState";
import { InlineAiService } from "./InlineAiService";
import { LiteCodeService } from "./LiteCodeService";
import { WorkspaceSymbolIndexService } from "./WorkspaceSymbolIndexService";
import { classifyWatchPaths, WorkspaceWatchService } from "./WorkspaceWatchService";

const electronShell = vi.hoisted(() => ({ trashItem: vi.fn(), showItemInFolder: vi.fn() }));
vi.mock("electron", () => ({ shell: electronShell }));
const hostId = host.id;
const ok = (stdout: string) => ({ stdout, stderr: "", exitCode: 0 });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("workspace watch", () => {
  it("classifies absolute and relative notifications, ignored subtrees and Git metadata", () => {
    const ignored = [".git/objects/a", ".git/logs/HEAD", "src/node_modules/library/a", "build",
      "dist/a", "sub/out/a", "target/bin", ".venv/py", "__pycache__/x", ".next/x"];
    expect(classifyWatchPaths("/repo", ignored)).toEqual({ changedPaths: [], gitChanged: false });
    for (const gitPath of [".git/HEAD", ".git/index", ".git/refs", ".git/refs/heads/main"]) {
      expect(classifyWatchPaths("/repo", [gitPath]).gitChanged).toBe(true);
    }
    expect(classifyWatchPaths("/repo", ["src/a", "/repo/src/a", "builder/b", "../outside", "/repo2/path"]))
      .toEqual({ changedPaths: ["/repo/src/a", "/repo/builder/b"], gitChanged: false });
  });

  it("batches each local root for 300 ms and cancels queued events on stop", () => {
    vi.useFakeTimers();
    const watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
    const open = vi.spyOn(fs, "watch").mockReturnValue(watcher as unknown as fs.FSWatcher);
    const emit = vi.fn();
    const svc = new WorkspaceWatchService({ run: vi.fn() }, emit);
    svc.start(host, true, { hostId, rootPath: "/repo" });
    svc.start(host, true, { hostId, rootPath: "/repo/" });
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith("/repo", { recursive: true }, expect.any(Function));
    const [, , notify] = open.mock.calls[0] as unknown as [string, fs.WatchOptions, fs.WatchListener<string>];
    for (const file of ["a", "a", "dist/a", ".git/index", "b"]) notify("rename", file);
    vi.advanceTimersByTime(299);
    expect(emit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(emit.mock.calls).toEqual([[{ type: "workspace-fs-changed", hostId, rootPath: "/repo", changedPaths: ["/repo/a", "/repo/b"], gitChanged: true }]]);
    notify("change", "other");
    svc.stop(hostId, "/repo");
    vi.advanceTimersByTime(300);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(watcher.close).toHaveBeenCalledTimes(1);
  });

  it("polls once per interval, limits files, preserves baseline and ignores late replies", async () => {
    vi.useFakeTimers();
    const run = vi.fn<RemoteCommandRunner["run"]>();
    let finish!: (value: ReturnType<typeof ok>) => void;
    run.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const emit = vi.fn();
    const svc = new WorkspaceWatchService({ run }, emit);
    const openFiles = Array.from({ length: 30 }, (_, index) => `/repo/f${index}`);
    svc.start(host, false, { hostId, rootPath: "/repo", openFiles });
    expect(run.mock.calls[0][1].slice(5)).toEqual(openFiles.slice(0, 24));
    expect(run.mock.calls[0][1][2]).toContain("status --porcelain=v1 -b");
    await vi.advanceTimersByTimeAsync(8000);
    expect(run).toHaveBeenCalledTimes(1);
    finish(ok(["first", ...Array(24).fill("1")].join("\n")));
    await vi.advanceTimersByTimeAsync(0);
    svc.updateOpenFiles(hostId, "/repo", [openFiles[0], openFiles[26]]);
    await vi.advanceTimersByTimeAsync(4000);
    finish(ok("second\n2\n3\n"));
    await vi.advanceTimersByTimeAsync(0);
    expect(emit.mock.calls).toEqual([[{ type: "workspace-fs-changed", hostId, rootPath: "/repo", changedPaths: [openFiles[0]], gitChanged: true }]]);
    await vi.advanceTimersByTimeAsync(4000);
    svc.dispose();
    finish(ok("third\n4\n4\n"));
    await vi.advanceTimersByTimeAsync(8000);
    expect(run).toHaveBeenCalledTimes(3);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it("falls back to the fingerprint poller when watch quota is exhausted", () => {
    vi.spyOn(fs, "watch").mockImplementation(() => { throw Object.assign(new Error(), { code: "ENOSPC" }); });
    const run = vi.fn().mockResolvedValue(ok("baseline"));
    const svc = new WorkspaceWatchService({ run }, vi.fn());
    svc.start(host, true, { hostId, rootPath: "/repo" });
    svc.dispose();
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("host file and Git operations", () => {
  let scratch: ReturnType<typeof makeScratch>;
  let runner: LocalHostRunner;
  let lite: LiteCodeService;
  let index: WorkspaceSymbolIndexService;
  let root: string;
  beforeEach(() => {
    scratch = makeScratch("moshi-watch-git-");
    root = join(scratch.root, "repo");
    fs.mkdirSync(root);
    runner = new LocalHostRunner(scratch.env);
    index = new WorkspaceSymbolIndexService(runner);
    lite = new LiteCodeService(runner, index);
  });
  afterEach(() => scratch.cleanup());

  function commitFixture() {
    git(scratch, root, "init", "-q", "-b", "main");
    git(scratch, root, "config", "user.name", "Author");
    git(scratch, root, "config", "user.email", "author@example.test");
    fs.writeFileSync(join(root, "a b"), "first\n");
    git(scratch, root, "add", ".");
    git(scratch, root, "commit", "-qm", "Initial commit");
    return { hostId, repositoryPath: root };
  }

  it("publishes files exclusively, indexes successful creates, renames and deletes safely", async () => {
    const path = join(root, "nested", "a '$'");
    const update = vi.spyOn(index, "updateFile");
    const attempts = await Promise.allSettled(["one", "two"].map(content => lite.createFile(host, { hostId, path, content })));
    expect(attempts.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(attempts.find(r => r.status === "rejected")?.reason.message).toContain("EEXIST");
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(host, path, fs.readFileSync(path, "utf8"));
    expect(fs.statSync(path).mode & 0o777).toBe(0o644);
    await expect(lite.createDir(host, { hostId, path })).rejects.toThrow();
    const dir = join(root, "empty");
    await lite.createDir(host, { hostId, path: dir });
    await expect(lite.renameEntry(host, { hostId, oldPath: path, newPath: dir })).rejects.toThrow("EEXIST");
    const renamed = join(dir, "b", "c");
    await lite.renameEntry(host, { hostId, oldPath: path, newPath: renamed });
    expect(fs.existsSync(renamed)).toBe(true);
    await lite.deleteEntry(host, false, { hostId, path: dir });
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("protects home, root, traversal, dangling destinations and the local Trash contract", async () => {
    for (const path of ["/", "///", "/./", root + "/../other", "relative"]) {
      await expect(lite.deleteEntry(host, false, { hostId, path })).rejects.toThrow();
      await expect(lite.createFile(host, { hostId, path })).rejects.toThrow();
    }
    await expect(lite.deleteEntry(host, true, { hostId, path: homedir() })).rejects.toThrow(/home/u);
    await expect(lite.deleteEntry(host, false, { hostId, path: scratch.home })).rejects.toThrow(/home/u);
    const path = join(root, "link");
    fs.symlinkSync("missing", path);
    await expect(lite.createFile(host, { hostId, path })).rejects.toThrow("EEXIST");
    await lite.revealInFinder(host, true, { hostId, path });
    expect(electronShell.showItemInFolder).toHaveBeenCalledWith(path);
    await expect(lite.revealInFinder(host, false, { hostId, path })).rejects.toThrow(/local/u);
    electronShell.trashItem.mockRejectedValueOnce(new Error("Trash unavailable"));
    await expect(lite.deleteEntry(host, true, { hostId, path })).rejects.toThrow("Trash unavailable");
    expect(fs.lstatSync(path).isSymbolicLink()).toBe(true);
    await lite.deleteEntry(host, true, { hostId, path, useTrash: false });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it("keeps trailing spaces in entry names and refuses a home alias", async () => {
    const path = join(root, "untouched");
    fs.writeFileSync(path, "original");
    await lite.createFile(host, { hostId, path: path + " ", content: "distinct" });
    await lite.deleteEntry(host, false, { hostId, path: path + " " });
    expect(fs.readFileSync(path, "utf8")).toBe("original");
    const alias = join(root, "home-alias");
    fs.symlinkSync(scratch.home, alias);
    await expect(lite.deleteEntry(host, false, { hostId, path: alias })).rejects.toThrow(/home/u);
    expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
  });

  it("accepts Git's C-quoted filenames in a text diff", async () => {
    const req = commitFixture();
    const relativePath = '文"件.md';
    const path = join(root, relativePath);
    fs.writeFileSync(path, "before\n");
    git(scratch, root, "add", ".");
    git(scratch, root, "commit", "-qm", "quoted path");
    fs.writeFileSync(path, "after\n");
    const patch = git(scratch, root, "diff", "-U0") + "\n";
    await lite.gitStageHunk(host, { ...req, relativePath, patch });
    expect(git(scratch, root, "show", ":" + relativePath)).toBe("after");
  });

  it("applies and reverses text hunks on the index and on disk", async () => {
    const req = commitFixture();
    const path = join(root, "a b");
    fs.writeFileSync(path, "second $(keep literal)\n");
    const patch = git(scratch, root, "diff", "-U0") + "\n";
    const hunk = { ...req, relativePath: "a b", patch };
    await lite.gitStageHunk(host, hunk);
    expect(git(scratch, root, "show", ":a b")).toBe("second $(keep literal)");
    await lite.gitUnstageHunk(host, hunk);
    expect(git(scratch, root, "show", ":a b")).toBe("first");
    await lite.gitRevertHunk(host, hunk);
    expect(fs.readFileSync(path, "utf8")).toBe("first\n");
    for (const [call, flags] of runner.calls.map((call, i) => [call, [["--cached"], ["--cached", "-R"], ["-R"]][i]] as const)) {
      expect(call.argv.slice(4)).toEqual(["a b", "-C", root, "apply", ...flags, "--unidiff-zero", "--whitespace=nowarn", "-"]);
      expect(Buffer.from(call.stdin!, "base64").toString()).toBe(patch);
    }
    for (const invalid of [patch + patch, patch.replace("+++ b/a b", "+++ b/other"), patch.replace("@@ -1 +1 @@", "@@ -1,2 +1 @@"), "not a patch"]) {
      await expect(lite.gitStageHunk(host, { ...hunk, patch: invalid })).rejects.toThrow(/diff/u);
    }
    await expect(lite.gitStageHunk(host, { ...hunk, relativePath: "../a" })).rejects.toThrow();
    expect(runner.calls).toHaveLength(3);
  });

  it("reads distinct HEAD, index and working baselines for a partially staged file", async () => {
    const req = commitFixture();
    const path = join(root, "a b");
    fs.writeFileSync(path, "staged\n");
    git(scratch, root, "add", "a b");
    fs.writeFileSync(path, "working\n");
    expect(await lite.readGitFilePair(host, { ...req, relativePath: "a b" })).toMatchObject({
      original: "first\n", staged: "staged\n", modified: "working\n", hasStagedBlob: true,
    });
  });

  it("writes large literal file contents through stdin without placing them on the command line", async () => {
    const path = join(root, "large file.ts");
    const content = "\uFEFF" + "中文 $(literal) `unchanged`\r\n".repeat(12000) + "no final newline";
    await lite.writeFile(host, { hostId, path, content });
    expect(fs.readFileSync(path, "utf8")).toBe(content);
    const call = runner.calls.find(({ argv }) => argv[3] === "moshi-lite-write")!;
    expect(call.argv.at(-1)).toBe(path);
    expect(call.argv.join(" ").length).toBeLessThan(4000);
    expect(Buffer.from(call.stdin!, "base64").toString("utf8")).toBe(content);
  });

  it("manages commits, branches, tags, stashes and worktrees with real Git", async () => {
    const req = commitFixture();
    const first = git(scratch, root, "rev-parse", "HEAD");
    await lite.gitCreateTag(host, { ...req, name: "release/1", revision: first, message: "-m is a message" });
    expect(await lite.gitTagList(host, req)).toEqual(["release/1"]);
    await lite.gitDeleteTag(host, { ...req, name: "release/1" });
    git(scratch, root, "checkout", "-qb", "topic");
    fs.writeFileSync(join(root, "a b"), "needle\n");
    git(scratch, root, "commit", "-qam", "Feature commit");
    const revision = git(scratch, root, "rev-parse", "HEAD");
    git(scratch, root, "checkout", "-q", "main");
    await lite.gitCherryPick(host, { ...req, revision });
    await lite.gitRevertCommit(host, { ...req, revision: "HEAD" });
    expect(fs.readFileSync(join(root, "a b"), "utf8")).toBe("first\n");
    await lite.gitReset(host, { ...req, revision: first, mode: "hard" });
    await lite.gitRenameBranch(host, { ...req, branch: "refs/heads/topic", newName: "renamed" });
    await lite.gitMergeBranch(host, { ...req, branch: "renamed" });
    await lite.gitRebaseBranch(host, { ...req, branch: "renamed" });
    await lite.gitDeleteBranch(host, { ...req, branch: "renamed" });
    expect(await lite.gitWorktreeList(host, req)).toEqual([{ path: root, head: revision, branch: "main" }]);
    git(scratch, root, "worktree", "add", "--detach", join(scratch.root, "second tree"), first);
    expect(await lite.gitWorktreeList(host, req)).toContainEqual({ path: join(scratch.root, "second tree"), head: first, detached: true });
    for (const [mode, query] of [["message", "feAtUre"], ["author", "author"], ["code", "needle"]] as const) {
      const commits = await lite.gitLogSearch(host, { ...req, mode, query, limit: 1, branch: "main" });
      expect(commits).toEqual([{ hash: revision, shortHash: revision.slice(0, 7), parents: [first], authorName: "Author",
        authorDate: expect.any(String), subject: "Feature commit", refs: ["HEAD -> main"] }]);
    }
    fs.writeFileSync(join(root, "new file"), "untracked\n");
    git(scratch, root, "stash", "push", "-u", "-m", "work");
    expect(await lite.gitStashList(host, req)).toEqual([{ ref: "stash@{0}", index: 0, branch: "main", date: expect.stringMatching(/^\d{4}-/u), message: "On main: work" }]);
    const stash = { ...req, stashRef: "stash@{0}" };
    expect(await lite.gitStashShow(host, stash)).toEqual([{ status: "A", path: "new file" }]);
    await lite.gitStashApply(host, stash);
    expect(fs.readFileSync(join(root, "new file"), "utf8")).toBe("untracked\n");
    await lite.gitStashDrop(host, stash);
    expect(await lite.gitStashList(host, req)).toEqual([]);
  });

  it("rejects malformed revisions, branch names, tags, reset modes and stash selectors before dispatch", async () => {
    const req = { hostId, repositoryPath: root };
    await expect(lite.gitReset(host, { ...req, revision: "HEAD", mode: "--hard" as SurfaceGitCommitOpRequest["mode"] })).rejects.toThrow();
    for (const revision of ["--help", "HEAD;pwd", "main..topic"]) {
      await expect(lite.gitCherryPick(host, { ...req, revision })).rejects.toThrow();
      await expect(lite.gitRevertCommit(host, { ...req, revision })).rejects.toThrow();
    }
    for (const name of ["--list", "a..b", "a.lock", "bad~", "refs//tag"]) {
      await expect(lite.gitCreateTag(host, { ...req, name })).rejects.toThrow();
      await expect(lite.gitDeleteTag(host, { ...req, name })).rejects.toThrow();
    }
    for (const branch of ["refs/heads/--force", "refs/remotes/origin/-q"]) {
      await expect(lite.gitDeleteBranch(host, { ...req, branch })).rejects.toThrow();
      await expect(lite.gitRenameBranch(host, { ...req, branch: "main", newName: branch })).rejects.toThrow();
      await expect(lite.gitMergeBranch(host, { ...req, branch })).rejects.toThrow();
      await expect(lite.gitRebaseBranch(host, { ...req, branch })).rejects.toThrow();
      await expect(lite.gitLogSearch(host, { ...req, branch, query: "x" })).rejects.toThrow();
    }
    for (const stashRef of ["--all", "stash@{0}\n", "stash@{0}^", "stash@{yesterday}"]) {
      await expect(lite.gitStashShow(host, { ...req, stashRef })).rejects.toThrow();
      await expect(lite.gitStashDrop(host, { ...req, stashRef })).rejects.toThrow();
      await expect(lite.gitStashApply(host, { ...req, stashRef })).rejects.toThrow();
    }
    expect(runner.calls).toEqual([]);
  });
});

describe("search and replace", () => {
  let scratch: ReturnType<typeof makeScratch>;
  let root: string;
  let runner: LocalHostRunner;
  beforeEach(() => {
    scratch = makeScratch("moshi-replace-");
    scratch.env.PATH += ":" + process.env.PATH;
    root = join(scratch.root, "repo");
    fs.mkdirSync(root);
    runner = new LocalHostRunner(scratch.env);
  });
  afterEach(() => scratch.cleanup());

  it.each(["rg", "git-grep", "grep"])("passes word and glob filters to %s", async (engine) => {
    for (const file of ["src/a.ts", "src/no.ts", "src/a.js", "src/nested/b.ts", "src/not-word.ts", "node_modules/src/a.ts"]) {
      const path = join(root, file);
      fs.mkdirSync(join(path, ".."), { recursive: true });
      fs.writeFileSync(path, file.endsWith("not-word.ts") ? "linker\n" : "LINK\n");
    }
    if (engine === "git-grep") {
      git(scratch, root, "init", "-q");
      git(scratch, root, "add", ".");
    }
    const hasRg = await runner.run(host, ["sh", "-c", 'export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; command -v rg >/dev/null 2>&1']).then(() => true, () => false);
    const expectedEngine = engine === "rg" && !hasRg ? "grep" : engine;
    const service = new CodeSearchService({ run: (h, argv, opts) => {
      const args = [...argv];
      if (engine !== "rg") args[2] = args[2].replace("if command -v rg", "if false && command -v rg");
      return runner.run(h, args, opts);
    } });
    const req = { hostId, rootPath: root, query: "link", wholeWord: true, includeGlobs: ["*.ts"], excludeGlobs: ["no.ts"] };
    const result = await service.search(host, req);
    expect(result.engine).toBe(expectedEngine);
    expect(result.groups.map(g => g.relativePath).sort()).toEqual(["src/a.ts", "src/nested/b.ts"]);
    expect((await service.search(host, { ...req, caseSensitive: true })).groups).toEqual([]);
    const preview = await service.replaceInFiles(host, { ...req, replacement: "NEW", dryRun: true });
    expect(preview.errors).toEqual([]);
    expect(preview.replacements).toBe(2);
    await expect(service.search(host, { ...req, includeGlobs: ["../*"] })).rejects.toThrow(/glob/u);
    await expect(service.search(host, { ...req, excludeGlobs: ["**\n*"] })).rejects.toThrow(/glob/u);
  });

  it("previews the full file, preserves permissions and CRLF, and merges duplicate target line filters", async () => {
    const path = join(root, "file");
    const original = "Cat catapult cat\r\nCAT\r\ncat";
    fs.writeFileSync(path, original, { mode: 0o751 });
    const service = new CodeSearchService(runner);
    const req = { hostId, rootPath: root, query: "cat", wholeWord: true, replacement: "$1", targetFiles: [{ path }] };
    expect(await service.replaceInFiles(host, { ...req, dryRun: true })).toEqual({ filesChanged: 1, replacements: 4, changedPaths: [path], errors: [] });
    expect(fs.readFileSync(path, "utf8")).toBe(original);
    expect(runner.calls.every(call => !call.stdin)).toBe(true);
    expect(await service.replaceInFiles(host, { ...req, targetFiles: [{ path, lines: [2] }, { path, lines: [3] }] }))
      .toEqual({ filesChanged: 1, replacements: 2, changedPaths: [path], errors: [] });
    expect(fs.readFileSync(path, "utf8")).toBe("Cat catapult cat\r\n$1\r\n$1");
    expect(fs.statSync(path).mode & 0o777).toBe(0o751);
    const result = await service.replaceInFiles(host, { ...req, regex: true, caseSensitive: true, query: "(C)at", replacement: "$1ow" });
    expect(result.replacements).toBe(1);
    expect(fs.readFileSync(path, "utf8")).toBe("Cow catapult cat\r\n$1\r\n$1");
  });

  it("preserves native replacement tokens, optional captures, zero-width matches and mixed line endings", async () => {
    const path = join(root, "tokens");
    const input = "λcat-cat\r\nCat!\n猫";
    const service = new CodeSearchService(runner);
    for (const query of ["(?<c>c)(at)(!)?", "(?=cat)", "(c)at"]) {
      fs.writeFileSync(path, input);
      const replacement = "$$ $& $` $' $1 $02 $3 $12 $0 $99 $<c> $<missing>";
      const expected = input.split(/(\r\n|\n)/u).map((part, index) =>
        index % 2 ? part : part.replace(new RegExp(query, "giu"), replacement)).join("");
      const result = await service.replaceInFiles(host, {
        hostId, rootPath: root, query, regex: true, replacement, targetFiles: [{ path }],
      });
      expect(result).toMatchObject({ replacements: 3, errors: [] });
      expect(fs.readFileSync(path, "utf8")).toBe(expected);
    }
  });

  it("contains backtracking off the main thread, aborts the batch and never writes timed-out output", async () => {
    const input = "a".repeat(100_000) + "!";
    const run = vi.fn().mockResolvedValue(ok("DATA\n" + Buffer.from(input).toString("base64")));
    const service = new CodeSearchService({ run });
    const path = join(root, "slow");
    let ticks = 0;
    const tick = setInterval(() => ticks++, 20);
    try {
      const result = await service.replaceInFiles(host, {
        hostId, rootPath: root, query: "^(a+)+$", regex: true, replacement: "X",
        targetFiles: [{ path }, { path: join(root, "second") }],
      });
      expect(result).toMatchObject({ filesChanged: 0, errors: [{ path, error: expect.stringMatching(/timed out/u) }] });
      expect(ticks).toBeGreaterThan(1);
      expect(run).toHaveBeenCalledOnce();
    } finally {
      clearInterval(tick);
    }
  });

  it("validates a malformed user expression off-thread before reading the target files", async () => {
    const run = vi.fn();
    await expect(new CodeSearchService({ run }).replaceInFiles(host, {
      hostId, rootPath: root, query: "(", regex: true, replacement: "X", targetFiles: [{ path: join(root, "file") }],
    })).rejects.toThrow("Invalid regular expression");
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects expanding replacement output before any write", async () => {
    const path = join(root, "expand");
    const run = vi.fn().mockResolvedValue(ok("DATA\n" + Buffer.from("a".repeat(10_000)).toString("base64")));
    const service = new CodeSearchService({ run });
    const result = await service.replaceInFiles(host, {
      hostId, rootPath: root, query: "a", regex: true, replacement: "$'", targetFiles: [{ path }],
    });
    expect(result).toMatchObject({ filesChanged: 0, errors: [{ path, error: expect.stringMatching(/output limit/u) }] });
    expect(run).toHaveBeenCalledOnce();
  });

  it("skips oversized and binary data, rejects traversal and symlinks, and protects intervening edits", async () => {
    const path = join(root, "a");
    const outside = join(scratch.home, "other");
    fs.writeFileSync(path, "match");
    fs.writeFileSync(outside, "match");
    fs.writeFileSync(join(root, "big"), Buffer.alloc(4194305, 65));
    fs.writeFileSync(join(root, "bin"), Buffer.from("match\0"));
    fs.symlinkSync(outside, join(root, "link"));
    fs.symlinkSync(scratch.home, join(root, "external"));
    const service = new CodeSearchService({ run: (h, argv, opts) => {
      if (argv[6] === "write") fs.writeFileSync(path, "another editor");
      return runner.run(h, argv, opts);
    } });
    const paths = [outside, root + "/../other", join(root, "link"), join(root, "external", "other"), path];
    const result = await service.replaceInFiles(host, { hostId, rootPath: root, query: "match", replacement: "replace",
      targetFiles: [...paths, join(root, "big"), join(root, "bin")].map(path => ({ path })) });
    expect(result.filesChanged).toBe(0);
    expect(result.errors?.map(e => e.path).sort()).toEqual(paths.sort());
    expect(fs.readFileSync(outside, "utf8")).toBe("match");
    expect(fs.readFileSync(path, "utf8")).toBe("another editor");
  });
});

describe("inline AI diagnostics", () => {
  const secrets = { get: vi.fn().mockResolvedValue("stored-key"), set: vi.fn(), clear: vi.fn() };
  const service = new InlineAiService(secrets, vi.fn());

  it.each(INLINE_AI_PROVIDERS)("probes %s with its configured protocol and token limit", async (provider) => {
    const data = provider === "claude" ? { content: [{ text: "OK" }] } :
      provider === "gemini" ? { candidates: [{}] } : { choices: [{ message: { content: "OK" } }] };
    const fetch = vi.fn().mockResolvedValue(Response.json(data));
    vi.stubGlobal("fetch", fetch);
    const req = { provider, model: "model", apiKeyOverride: " override ", baseUrl: "https://provider.test/v1/" };
    const result = await service.testConnection(req);
    expect(result).toMatchObject({ ok: true, model: "model", latencyMs: expect.any(Number) });
    const [url, options] = fetch.mock.calls[0];
    const expected = provider === "gemini" ? "models/model:generateContent?key=override" : provider === "claude" ? "messages" : "chat/completions";
    expect(url).toBe("https://provider.test/v1/" + expected);
    expect(options.method).toBe("POST");
    expect(options.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(options.body);
    expect(provider === "gemini" ? body.generationConfig.maxOutputTokens : body.max_tokens).toBe(8);
    if (provider === "claude") expect(options.headers["x-api-key"]).toBe("override");
    else if (provider !== "gemini") expect(options.headers.authorization).toBe("Bearer override");

    fetch.mockResolvedValueOnce(Response.json(provider === "gemini" ? { models: [{ name: "models/example" }] } : { data: [{ id: "example" }] }));
    expect(await service.listModels({ ...req, apiKeyOverride: "" })).toEqual({ models: ["example"] });
    expect(fetch.mock.calls[1][0]).toBe("https://provider.test/v1/models" + (provider === "gemini" ? "?key=stored-key" : ""));
    expect(fetch.mock.calls[1][1].method).toBe("GET");
  });

  it("reports API rejection, timeouts, empty lists and invalid provider responses", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockRejectedValueOnce(new DOMException("deadline", "TimeoutError"))
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(new Response("<html>sign in</html>"));
    vi.stubGlobal("fetch", fetch);
    const req = { provider: "deepseek" as const };
    expect(await service.testConnection(req)).toMatchObject({ ok: false, message: expect.stringContaining("401") });
    expect(await service.listModels(req)).toEqual({ models: INLINE_AI_PROVIDER_META.deepseek.suggestedModels, error: expect.stringMatching(/timed out/u) });
    expect(await service.listModels(req)).toMatchObject({ error: expect.stringContaining("no models") });
    expect(await service.testConnection(req)).toMatchObject({ ok: false, message: expect.stringContaining("JSON") });
  });
});

describe("native snap bounds in screen coordinates", () => {
  const area = { x: -1440, y: -180, width: 1440, height: 876 };
  const owner = { x: -1490, y: -208, width: 1750, height: 950 };
  it.each(["top", "bottom", "left", "right"] as const)("clamps the %s preview to the selected display", (edge) => {
    const preview = computeNativePreviewBounds(owner, edge, area);
    expect(preview.x).toBeGreaterThanOrEqual(area.x);
    expect(preview.y).toBeGreaterThanOrEqual(area.y);
    expect(preview.x + preview.width).toBeLessThanOrEqual(area.x + area.width);
    expect(preview.y + preview.height).toBeLessThanOrEqual(area.y + area.height);
    const cursor = { x: edge === "left" ? owner.x : edge === "right" ? owner.x + owner.width : owner.x + 400,
      y: edge === "top" ? owner.y : edge === "bottom" ? owner.y + owner.height : owner.y + 300 };
    expect(detectSnapEdge(cursor, owner)).toBe(edge);
  });
  it("preserves the inset window edge on a display with a positive origin", () => {
    const b = { x: 2300, y: 100, width: 800, height: 600 };
    expect(computeNativePreviewBounds(b, "right", { x: 1920, y: 23, width: 1680, height: 1027 }))
      .toEqual({ x: 2876, y: 100, width: 224, height: 600 });
  });
});
