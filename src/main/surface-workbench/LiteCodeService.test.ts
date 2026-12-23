import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SurfaceGitCommitOpRequest } from "../../shared/surface-workbench";
import type { RemoteCommandRunner } from "../providers/ccmux/ssh-runner";
import { testHost as host } from "../workbench/git-actions/git-actions-test-support";
import { LiteCodeService } from "./LiteCodeService";
import { WorkspaceSymbolIndexService } from "./WorkspaceSymbolIndexService";

const fs = vi.hoisted(() => ({ realpath: vi.fn(), stat: vi.fn() }));
const shell = vi.hoisted(() => ({ trashItem: vi.fn(), showItemInFolder: vi.fn() }));
vi.mock("node:os", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:os")>(),
  homedir: () => "/home/dev",
}));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  ...fs,
}));
vi.mock("electron", () => ({ shell }));

const repo = { hostId: host.id, repositoryPath: "/repo" };
const workspace = { hostId: host.id, rootPath: "/repo" };

function reply(stdout = "", stderr = "", exitCode = 0) {
  return { stdout, stderr, exitCode };
}

let run: ReturnType<typeof vi.fn<RemoteCommandRunner["run"]>>;
let service: LiteCodeService;
let index: WorkspaceSymbolIndexService;

beforeEach(() => {
  vi.resetAllMocks();
  fs.realpath.mockImplementation(async (path: string) => path);
  fs.stat.mockImplementation(async (path: string) => ({ dev: 1, ino: path === "/" ? 1 : path === "/home/dev" ? 2 : 3 }));
  run = vi.fn<RemoteCommandRunner["run"]>().mockResolvedValue(reply());
  index = new WorkspaceSymbolIndexService({ run });
  service = new LiteCodeService({ run }, index);
});
afterEach(() => {
  index.dispose();
  vi.restoreAllMocks();
});

describe("Lite Code file operations", () => {
  it("updates the index after a successful write and preserves it on save failure", async () => {
    const update = vi.spyOn(index, "updateFile");
    const request = { hostId: host.id, path: "/repo/sub/./test.ts", content: "export const 名 = 1;\n" };
    run.mockResolvedValueOnce(reply("OK\t0\t0"));
    const now = Math.floor(Date.now() / 1000);
    const saved = await service.writeFile(host, request);
    expect(saved).toMatchObject({ path: "/repo/sub/test.ts", size: Buffer.byteLength(request.content) });
    expect(saved.modifiedAt).toBeGreaterThanOrEqual(now);
    expect(run).toHaveBeenCalledExactlyOnceWith(host,
      ["sh", "-c", expect.stringContaining('mv -f -- "$tmp" "$file"'), "moshi-lite-write", "/repo/sub/test.ts"],
      { timeoutMs: 20_000, stdin: Buffer.from(request.content).toString("base64") });
    expect(update).toHaveBeenCalledExactlyOnceWith(host, "/repo/sub/test.ts", request.content);
    run.mockResolvedValueOnce(reply("ERR\tNO_DIR"));
    await expect(service.writeFile(host, request)).rejects.toThrow("Failed to save file (NO_DIR)");
    await expect(service.writeFile(host, { ...request, content: "é".repeat(2_097_153) })).rejects.toThrow("4 MB");
    expect(run).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledOnce();
  });

  it("publishes file contents and rejects collisions, root changes and self-nesting renames", async () => {
    const update = vi.spyOn(index, "updateFile");
    const path = "/repo/with spaces/a.ts";
    await service.createFile(host, { hostId: host.id, path, content: "let a = 1;" });
    expect(run).toHaveBeenLastCalledWith(host,
      ["sh", "-c", expect.stringContaining('link "$tmp" "$file"'), "moshi-create", path],
      { timeoutMs: 20_000, stdin: Buffer.from("let a = 1;").toString("base64") });
    expect(update).toHaveBeenCalledExactlyOnceWith(host, path, "let a = 1;");
    run.mockResolvedValueOnce(reply("EEXIST\n"));
    await expect(service.createFile(host, { hostId: host.id, path })).rejects.toThrow("EEXIST");
    expect(update).toHaveBeenCalledOnce();
    await expect(service.createDir(host, { hostId: host.id, path: "/" })).rejects.toThrow("filesystem root");
    await expect(service.renameEntry(host, { hostId: host.id, oldPath: "/repo/old", newPath: "/repo/old/child" })).rejects.toThrow("inside itself");
    expect(run).toHaveBeenCalledTimes(2);
    await service.createDir(host, { hostId: host.id, path: "/repo/new" });
    expect(run).toHaveBeenLastCalledWith(host, ["mkdir", "-p", "--", "/repo/new"], { timeoutMs: 20_000 });
    run.mockResolvedValueOnce(reply("EEXIST"));
    await expect(service.renameEntry(host, { hostId: host.id, oldPath: path, newPath: "/repo/taken" })).rejects.toThrow("EEXIST");
    expect(run).toHaveBeenLastCalledWith(host,
      ["sh", "-c", expect.stringContaining("mv -n"), "moshi-rename", path, "/repo/taken"],
      { timeoutMs: 20_000 });
  });

  it("protects the local home and root by canonical path and inode before trashing", async () => {
    const remove = (path: string) => service.deleteEntry(host, true, { hostId: host.id, path });
    fs.realpath.mockImplementation(async (path: string) => path === "/alias" ? "/home" : path);
    await expect(remove("/alias/dev")).rejects.toThrow("home directory");
    fs.stat.mockResolvedValueOnce({ dev: 1, ino: 1 });
    await expect(remove("/other/root-alias")).rejects.toThrow("root or the home directory");
    fs.stat.mockRejectedValueOnce(Object.assign(new Error("File unavailable"), { code: "EACCES" }));
    await expect(remove("/other/file")).rejects.toThrow("File unavailable");
    expect(shell.trashItem).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();

    await remove("/other/file");
    expect(shell.trashItem).toHaveBeenCalledExactlyOnceWith("/other/file");
    expect(run).not.toHaveBeenCalled();
  });

  it("handles local and remote removal and reveals only local files", async () => {
    const request = { hostId: host.id, path: "/repo/old file", useTrash: false };
    fs.stat.mockRejectedValueOnce(Object.assign(new Error("Missing"), { code: "ENOENT" }));
    await expect(service.deleteEntry(host, true, request)).resolves.toBeUndefined();
    expect(run).toHaveBeenLastCalledWith(host,
      ["sh", "-c", expect.stringContaining('rm -rf -- "$1"'), "moshi-delete", request.path], { timeoutMs: 20_000 });
    run.mockResolvedValueOnce(reply("UNSAFE\n"));
    await expect(service.deleteEntry(host, false, request)).rejects.toThrow("home directory");
    expect(shell.trashItem).not.toHaveBeenCalled();
    await expect(service.revealInFinder(host, false, request)).rejects.toThrow("local files only");
    await service.revealInFinder(host, true, request);
    expect(shell.showItemInFolder).toHaveBeenCalledExactlyOnceWith(request.path);
  });
});

describe("Lite Code Git operations", () => {
  it("preserves presence flags across Git blob versions and suppresses binary text", async () => {
    const request = { ...repo, relativePath: "src/new.ts" };
    const plain = Buffer.from("index").toString("base64");
    run.mockResolvedValueOnce(reply(`OK\t0\t1\t1\nMOD\t${plain}\nIDX\t${plain}\n`));
    await expect(service.readGitFilePair(host, request)).resolves.toEqual({
      repositoryPath: "/repo", relativePath: "src/new.ts", absolutePath: "/repo/src/new.ts",
      original: "", modified: "index", staged: "index", hasStagedBlob: true,
      isNew: true, isDeleted: false, isBinary: false,
    });
    const binary = Buffer.from([0, 1]).toString("base64");
    run.mockResolvedValueOnce(reply(`OK\t1\t0\nORIG\t${binary}\n`));
    const deleted = await service.readGitFilePair(host, { ...request, revision: "HEAD" });
    expect(deleted).toMatchObject({ original: "", modified: "", isDeleted: true, isBinary: true, revision: "HEAD" });
    expect(deleted).not.toHaveProperty("staged");
    run.mockResolvedValueOnce(reply("ERR\tTOO_LARGE"));
    await expect(service.readGitFilePair(host, request)).rejects.toThrow("TOO_LARGE");
  });

  it("applies hunk direction and target checks before running Git", async () => {
    const patch = [
      'diff --git "a/src/with space.ts" "b/src/with space.ts"', "index 1234567..abcdef0 100644",
      "--- a/src/with space.ts\t", "+++ b/src/with space.ts\t", "@@ -1 +1 @@", "-old", "+new",
      "\\ No newline at end of file",
    ].join("\n");
    const request = { ...repo, relativePath: "src/with space.ts", patch };
    await service.gitStageHunk(host, request);
    await service.gitUnstageHunk(host, request);
    await service.gitRevertHunk(host, request);
    expect(run.mock.calls.map(([, argv]) => argv.slice(8, -3))).toEqual([["--cached"], ["--cached", "-R"], ["-R"]]);
    for (const [, argv, options] of run.mock.calls) {
      expect(argv.slice(3, 7)).toEqual(["moshi-hunk", "src/with space.ts", "-C", "/repo"]);
      expect(argv[7]).toBe("apply");
      expect(Buffer.from(options!.stdin!, "base64").toString()).toBe(patch + "\n");
    }
    await expect(service.gitStageHunk(host, { ...request, relativePath: "elsewhere.ts" })).rejects.toThrow("Invalid unified diff");
    await expect(service.gitStageHunk(host, { ...request, patch: patch + "\n--- a/other.ts\n+++ b/other.ts\n@@ -1 +1 @@\n-old\n+new\n" }))
      .rejects.toThrow("Invalid unified diff");
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("checks single revisions and maps branch, reset, and tag actions to isolated argv", async () => {
    await service.gitCherryPick(host, { ...repo, revision: "HEAD~2" });
    await service.gitRevertCommit(host, { ...repo, revision: "release-1" });
    await service.gitReset(host, { ...repo, revision: "HEAD~1" });
    await service.gitCreateTag(host, { ...repo, name: "v2.0", message: "release 2", revision: "HEAD" });
    await service.gitDeleteTag(host, { ...repo, name: "v1.0" });
    await service.gitDeleteBranch(host, { ...repo, branch: "refs/heads/old", force: true });
    await service.gitRenameBranch(host, { ...repo, branch: "refs/heads/old", newName: "new" });
    await service.gitMergeBranch(host, { ...repo, branch: "refs/remotes/origin/main" });
    await service.gitRebaseBranch(host, { ...repo, branch: "refs/remotes/origin/main" });
    expect(run.mock.calls.map(([, argv]) => argv.slice(3))).toEqual([
      ["cherry-pick", "HEAD~2"], ["revert", "--no-edit", "release-1"],
      ["reset", "--mixed", "HEAD~1", "--"], ["tag", "-a", "-m", "release 2", "v2.0", "HEAD"],
      ["tag", "-d", "v1.0"], ["branch", "-D", "old"], ["branch", "-m", "old", "new"],
      ["merge", "--no-edit", "refs/remotes/origin/main"], ["rebase", "refs/remotes/origin/main"],
    ]);
    await expect(service.gitCherryPick(host, { ...repo, revision: "HEAD~2..HEAD" })).rejects.toThrow("single git revision");
    await expect(service.gitCreateTag(host, { ...repo, name: "release/.hidden" })).rejects.toThrow("git ref name");
    await expect(service.gitReset(host, { ...repo, revision: "HEAD", mode: "--invalid" as SurfaceGitCommitOpRequest["mode"] })).rejects.toThrow("reset mode");
    expect(run).toHaveBeenCalledTimes(9);
  });

  it("parses stash metadata and worktree state and rejects unsafe stash selectors", async () => {
    run.mockResolvedValueOnce(reply("2026-11-01T08:00:00Z\0On feature/a: Save draft\n2026-10-01T08:00:00Z\0misc\n"));
    await expect(service.gitStashList(host, repo)).resolves.toEqual([
      { ref: "stash@{0}", index: 0, date: "2026-11-01T08:00:00Z", message: "On feature/a: Save draft", branch: "feature/a" },
      { ref: "stash@{1}", index: 1, date: "2026-10-01T08:00:00Z", message: "misc" },
    ]);
    const stash = { ...repo, stashRef: "stash@{1}" };
    run.mockResolvedValueOnce(reply(["M", "changed.ts", "A", "new file.ts", ""].join("\0")));
    await expect(service.gitStashShow(host, stash)).resolves.toEqual([
      { status: "M", path: "changed.ts" }, { status: "A", path: "new file.ts" },
    ]);
    await service.gitStashApply(host, stash);
    await service.gitStashDrop(host, stash);
    expect(run.mock.calls.slice(2).map(([, argv]) => argv.slice(3))).toEqual([
      ["stash", "apply", "stash@{1}"], ["stash", "drop", "stash@{1}"],
    ]);
    await expect(service.gitStashDrop(host, { ...stash, stashRef: "--all" })).rejects.toThrow("stash reference");
    expect(run).toHaveBeenCalledTimes(4);

    run.mockResolvedValueOnce(reply([
      ["worktree /repo", "HEAD abc123", "branch refs/heads/main"],
      ["worktree /tmp/second repo", "HEAD def456", "detached"],
      ["worktree /tmp/bare", "bare"],
    ].map(fields => fields.join("\0")).join("\0\0") + "\0\0"));
    await expect(service.gitWorktreeList(host, repo)).resolves.toEqual([
      { path: "/repo", head: "abc123", branch: "main" },
      { path: "/tmp/second repo", head: "def456", detached: true },
      { path: "/tmp/bare", head: "", bare: true },
    ]);
  });

  it("returns Git action output and propagates a failed sync with diagnostics", async () => {
    run.mockResolvedValueOnce(reply("refs updated\n", "remote warning"));
    await expect(service.gitFetch(host, repo)).resolves.toEqual({ ok: true, output: "refs updated\n\nremote warning" });
    expect(run).toHaveBeenLastCalledWith(host, ["git", "-C", "/repo", "fetch", "--all", "--prune"], { timeoutMs: 60_000 });
    run.mockResolvedValueOnce(reply("", "non-fast-forward", 1));
    await expect(service.gitPull(host, repo)).rejects.toThrow("non-fast-forward");
    expect(run).toHaveBeenLastCalledWith(host, ["git", "-C", "/repo", "pull", "--ff-only"], { timeoutMs: 60_000 });
    run.mockResolvedValueOnce(reply("", "", 1));
    await expect(service.gitUndoLastCommit(host, repo)).rejects.toThrow("git reset failed");
    expect(run).toHaveBeenLastCalledWith(host, ["git", "-C", "/repo", "reset", "--soft", "HEAD~1"], { timeoutMs: 30_000 });
  });

  it("requires a commit message, preserves amend intent and propagates command failures", async () => {
    await expect(service.gitCommit(host, { ...repo, message: "  " })).rejects.toThrow("Commit message cannot be empty");
    expect(run).not.toHaveBeenCalled();
    run.mockResolvedValueOnce(reply("Created commit\n"));
    await expect(service.gitCommit(host, { ...repo, message: "  Fix editor  " })).resolves.toEqual({
      ok: true, output: "Created commit",
    });
    run.mockResolvedValueOnce(reply("", "hook declined the commit", 1));
    await expect(service.gitCommit(host, { ...repo, message: "Rejected change" })).rejects.toThrow("hook declined the commit");
    await service.gitCommitAmend(host, { ...repo, message: "" });
    await service.gitCommitAmend(host, { ...repo, message: "  Reword subject " });
    expect(run.mock.calls.map(([, argv]) => argv)).toEqual([
      ["git", "-C", "/repo", "commit", "-m", "Fix editor"],
      ["git", "-C", "/repo", "commit", "-m", "Rejected change"],
      ["git", "-C", "/repo", "commit", "--amend", "--no-edit"],
      ["git", "-C", "/repo", "commit", "--amend", "-m", "Reword subject"],
    ]);
  });
});

describe("Lite Code TODO scan", () => {
  it("parses rg JSON and git grep output, deduplicates lines and filters requested tags", async () => {
    const jsonMatch = JSON.stringify({
      type: "match", data: { path: { text: "./src/a.ts" }, line_number: 3, lines: { text: "// TODO: update\n" }, submatches: [{ start: 3 }] },
    });
    run.mockResolvedValueOnce(reply([
      '{"type":"begin"}', "{malformed", jsonMatch, jsonMatch,
      "./src/b.ts:12:4:# FIXME: remove", "./src/b.ts:12:8:# FIXME: remove", "bad row",
    ].join("\n")));
    await expect(service.scanTodos(host, { ...workspace, tags: [" TODO ", "FIXME", "x.*"], maxResults: 1 })).resolves.toEqual([
      { path: "/repo/src/a.ts", relativePath: "src/a.ts", line: 3, tag: "TODO", text: "// TODO: update" },
      { path: "/repo/src/b.ts", relativePath: "src/b.ts", line: 12, tag: "FIXME", text: "# FIXME: remove" },
    ]);
    expect(run).toHaveBeenCalledExactlyOnceWith(host, [
      "sh", "-c", expect.any(String), "moshi-lite-todo", "/repo",
      expect.stringContaining("(TODO|FIXME)"), "10",
    ], { timeoutMs: 10_000 });
    await expect(service.scanTodos(host, { ...workspace, tags: ["(", ""] })).resolves.toEqual([]);
    expect(run).toHaveBeenCalledOnce();
    run.mockRejectedValueOnce(new Error("SSH offline"));
    await expect(service.scanTodos(host, workspace)).resolves.toEqual([]);
  });
});
