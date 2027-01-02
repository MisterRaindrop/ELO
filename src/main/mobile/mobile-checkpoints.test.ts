import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { deletingWorktree, heldWorktrees } from "../worktrees/worktree-guard-fixture";
import { LocalCommandRunner } from "../remote/local-runner";
import { MobileCheckpoints } from "./mobile-checkpoints";

const execute = promisify(execFile);
const host = { id: "test-host" } as HostRecord;
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function repository(committed = true) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "moshi-checkpoint-test-")));
  roots.push(root);
  const directory = join(root, "repo ' $(literal)");
  const store = join(root, "bridge");
  await mkdir(directory);
  const git = async (...args: string[]) => (await execute("git", ["-C", directory, ...args])).stdout.trimEnd();
  await git("init", "--quiet", "--initial-branch=main");
  const write = (name: string, content: string) => writeFile(join(directory, name), content);
  const read = (name: string) => readFile(join(directory, name), "utf8");
  const remove = (name: string) => rm(join(directory, name), { recursive: true, force: true });
  await write(".gitignore", ".env\nnode_modules/\nignored-but-staged\n");
  await write("modified.txt", "original\n");
  await write("deleted.txt", "restore me\n");
  if (committed) {
    await git("add", "-A");
    await git("-c", "user.name=Mobile Test", "-c", "user.email=mobile@example.test", "-c", "commit.gpgSign=false", "commit", "-qm", "Initial");
  }
  let now = 42;
  const service = () => new MobileCheckpoints(new LocalCommandRunner(), (id) => id === host.id ? host : undefined, store, () => now++);
  const input = { hostId: host.id, sessionId: "session", directory };
  return { root, directory, store, git, read, write, remove, service, input, checkpoints: service() };
}

describe.skipIf(process.platform === "win32")("mobile shadow checkpoints", () => {
  it.each([false, true])("rejects reused worktree paths (legacy=%s)", async (legacy) => {
    const f = await repository();
    const directory = join(f.root, "linked");
    await f.git("worktree", "add", "-qb", "linked", directory);
    const input = { ...f.input, directory };
    const { checkpoint } = await f.checkpoints.create(input);
    if (legacy) {
      await writeFile(join(f.store, "checkpoints.json"), JSON.stringify([{ ...checkpoint, workspaceId: undefined, createdAt: 1000 }]));
    }
    await f.git("worktree", "remove", directory);
    await f.git("worktree", "add", directory, "linked");
    const file = join(directory, "modified.txt");
    await writeFile(file, "replacement");
    const request = { checkpointId: checkpoint.id };
    await expect(f.checkpoints.restore(request)).rejects.toThrow(/workspace/u);
    await expect(f.checkpoints.diff(request)).rejects.toThrow(/workspace/u);
    expect(await readFile(file, "utf8")).toBe("replacement");
    expect((await f.checkpoints.list(input)).checkpoints).toHaveLength(1);
    await writeFile(file, "original\n");
    expect((await f.checkpoints.create(input)).checkpoint.id).not.toBe(checkpoint.id);
    await expect(f.checkpoints.restore(request)).rejects.toThrow(/workspace/u);
  });

  it("refuses missing and invalid workspace ids without repairing them", async () => {
    const f = await repository();
    const { checkpoint } = await f.checkpoints.create(f.input);
    const request = { checkpointId: checkpoint.id };
    await f.remove(".git/moshi-workspace-id");
    await expect(f.checkpoints.diff(request)).rejects.toThrow(/workspace/u);
    await expect(f.checkpoints.restore(request)).rejects.toThrow(/workspace/u);
    await expect(f.read(".git/moshi-workspace-id")).rejects.toMatchObject({ code: "ENOENT" });
    await f.write(".git/moshi-workspace-id", "invalid");
    await expect(f.checkpoints.create(f.input)).rejects.toThrow(/workspace/u);
    expect(await f.read(".git/moshi-workspace-id")).toBe("invalid");
  });

  it("accepts an older linked checkout without stamping legacy history", async () => {
    const f = await repository();
    const directory = join(f.root, "linked");
    await f.git("worktree", "add", "-qb", "linked", directory);
    const input = { ...f.input, directory };
    const { checkpoint } = await f.checkpoints.create(input);
    await writeFile(join(f.store, "checkpoints.json"), JSON.stringify([{ ...checkpoint, workspaceId: undefined, createdAt: Date.now() }]));
    const file = ".git/worktrees/linked/moshi-workspace-id";
    await f.remove(file);
    const request = { checkpointId: checkpoint.id };
    await f.checkpoints.diff(request);
    const { safetyBackup } = await f.checkpoints.restore(request);
    expect(safetyBackup).not.toHaveProperty("workspaceId");
    await expect(f.read(file)).rejects.toMatchObject({ code: "ENOENT" });
    const current = (await f.checkpoints.create(input)).checkpoint;
    expect(current.id).not.toBe(safetyBackup.id);
    expect((await f.checkpoints.restore(request)).safetyBackup.workspaceId).toBe(current.workspaceId);
  });

  it("deduplicates concurrent requests, persists the list and pins Git objects across GC", async () => {
    const f = await repository();
    await mkdir(join(f.directory, "subdir"));
    await f.write("subdir/draft.txt", "not committed\n");
    const input = { ...f.input, directory: join(f.directory, "subdir"), label: "Before editing" };
    const [{ checkpoint }, duplicate] = await Promise.all([f.checkpoints.create(input), f.checkpoints.create(input)]);
    expect(duplicate.checkpoint).toEqual(checkpoint);
    const workspaceId = (await f.read(".git/moshi-workspace-id")).trim();
    expect(checkpoint).toMatchObject({ workspaceId });
    const files = await readdir(join(f.directory, ".git"));
    expect(files.filter((name) => name.startsWith("moshi-workspace-id"))).toEqual(["moshi-workspace-id"]);
    expect(checkpoint).toMatchObject({ ...input, branch: "main", createdAt: 42, summary: "1 file modified" });
    const backup = join(f.directory, ".git", "moshi-checkpoints");
    expect(await f.git("for-each-ref", "refs/moshi/checkpoints")).toBe("");
    expect(await f.git(`--git-dir=${backup}`, "show", checkpoint.treeHash + ":subdir/draft.txt")).toBe("not committed");
    expect(await f.service().list(input)).toEqual({ checkpoints: [checkpoint] });
    expect(await f.service().list({ ...input, hostId: "a-different-host" })).toEqual({ checkpoints: [] });
    expect(await f.service().list({ ...input, directory: f.directory })).toEqual({ checkpoints: [] });
    await f.git("gc", "--prune=now");
    await expect(f.git("cat-file", "-t", checkpoint.treeHash)).rejects.toThrow();
    expect(await f.git(`--git-dir=${backup}`, "cat-file", "-t", checkpoint.treeHash)).toBe("tree");
    expect((await f.service().diff({ checkpointId: checkpoint.id })).diff).toBe("");
    expect(await f.git("log", "--all", "--format=%s")).toBe("Initial");
  });

  it("preserves a checkpoint published by another writer after history was read", async () => {
    const f = await repository();
    const { checkpoint: initial } = await f.checkpoints.create(f.input);
    await f.checkpoints.list(f.input);
    const external = { ...initial, id: randomUUID(), sessionId: "external-session" };
    const file = join(f.store, "checkpoints.json");
    await writeFile(`${file}.external`, JSON.stringify([external, initial]));
    await rename(`${file}.external`, file);

    await f.write("modified.txt", "next local edit");
    const { checkpoint: local } = await f.checkpoints.create(f.input);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual([local, external, initial]);
  });

  it("uses the Rust forwarder without opening a repository", async () => {
    const f = await repository();
    const hostLookup = vi.fn();
    const forward = vi.fn(async () => ({ checkpoint: { id: "rust" } }));
    const service = new MobileCheckpoints(new LocalCommandRunner(), hostLookup, f.store, Date.now, forward);
    await expect(service.create(f.input)).resolves.toEqual({ checkpoint: { id: "rust" } });
    expect(forward).toHaveBeenCalledWith("checkpoint:create", f.input);
    expect(hostLookup).not.toHaveBeenCalled();
    await expect(readFile(join(f.store, "checkpoints.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps a deletion out of the worktree while Rust restores a checkpoint in it", async () => {
    const f = await repository();
    const { checkpoint } = await f.checkpoints.create(f.input);
    const held = heldWorktrees();
    const during: string[][] = [];
    const forward = vi.fn(async () => { during.push([...held]); return {}; });
    const lookup = vi.fn((id: string) => id === host.id ? host : undefined);
    const service = new MobileCheckpoints(new LocalCommandRunner(), lookup, f.store, Date.now, forward);
    await service.restore({ checkpointId: checkpoint.id });
    expect(during).toEqual([[checkpoint.repositoryRoot]]);
    expect(held).toEqual([]);
    deletingWorktree(checkpoint.repositoryRoot);
    await expect(service.restore({ checkpointId: checkpoint.id })).rejects.toThrow("正在删除");
    expect(forward).toHaveBeenCalledOnce();
  });

  it("moves legacy checkpoint refs to the private store while preserving their history", async () => {
    const f = await repository();
    const { checkpoint } = await f.checkpoints.create(f.input);
    const ref = `refs/moshi/checkpoints/${checkpoint.id}`;
    await f.git("update-ref", ref, checkpoint.treeHash);
    await f.remove(".git/moshi-checkpoints");
    await f.write("modified.txt", "new content\n");
    const result = await f.service().diff({ checkpointId: checkpoint.id });
    expect(result.checkpoint).toEqual(checkpoint);
    expect(result.diff).toContain("+new content");
    expect(await f.git("for-each-ref", "refs/moshi/checkpoints")).toBe("");
  });

  it("retries a shared history load after the file is repaired", async () => {
    const f = await repository();
    const { checkpoint } = await f.checkpoints.create(f.input);
    const historyPath = join(f.store, "checkpoints.json");
    await writeFile(historyPath, '[{"id":"invalid"}]');
    const checkpoints = f.service();
    await Promise.all([
      expect(checkpoints.list(f.input)).rejects.toThrow("Invalid checkpoint history"),
      expect(checkpoints.list(f.input)).rejects.toThrow("Invalid checkpoint history"),
    ]);

    await writeFile(historyPath, JSON.stringify([checkpoint]));
    await expect(checkpoints.list(f.input)).resolves.toEqual({ checkpoints: [checkpoint] });
  });

  it("diffs modified, deleted and untracked files and restores them with a reversible safety backup", async () => {
    const f = await repository();
    const head = await f.git("rev-parse", "HEAD");
    await f.write("modified.txt", "checkpoint state\n");
    await f.write("untracked-at-checkpoint.txt", "restore untracked too\n");
    const { checkpoint } = await f.checkpoints.create(f.input);
    await f.write("modified.txt", "already staged\n");
    await f.git("add", "modified.txt");
    await f.write("modified.txt", "current worktree\n");
    await f.write("ignored-but-staged", "staged despite ignore rule\n");
    await f.git("add", "-f", "ignored-but-staged");
    await f.remove("deleted.txt");
    await f.remove("untracked-at-checkpoint.txt");
    await f.write("untracked 'file\nname.txt", "remove from restore\n");
    await f.write(".env", "keep secret");
    await mkdir(join(f.directory, "node_modules"));
    await f.write("node_modules/example.js", "keep dependency");
    const indexPath = join(f.directory, ".git/index");
    const index = await readFile(indexPath);

    const diff = await f.checkpoints.diff({ checkpointId: checkpoint.id });
    expect(diff).toMatchObject({ checkpoint, filesChanged: 5, insertions: 3, deletions: 3, truncated: false });
    expect(diff.diff).toContain("-checkpoint state\n+current worktree");
    expect(diff.diff).toContain("ignored-but-staged");
    expect(diff.diff).not.toContain("keep secret");

    const { restored, safetyBackup } = await f.checkpoints.restore({ checkpointId: checkpoint.id });
    expect(restored).toEqual(checkpoint);
    expect(safetyBackup).toMatchObject({ label: "回滚前自动备份", summary: "4 files modified" });
    expect(await f.read("modified.txt")).toBe("checkpoint state\n");
    expect(await f.read("deleted.txt")).toBe("restore me\n");
    expect(await f.read("untracked-at-checkpoint.txt")).toBe("restore untracked too\n");
    await expect(f.read("untracked 'file\nname.txt")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(f.read("ignored-but-staged")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await f.read(".env")).toBe("keep secret");
    expect(await f.read("node_modules/example.js")).toBe("keep dependency");
    expect(await readFile(indexPath)).toEqual(index);
    expect(await f.git("rev-parse", "HEAD")).toBe(head);
    expect(await f.git("show", ":modified.txt")).toBe("already staged");

    await f.service().restore({ checkpointId: safetyBackup.id });
    expect(await f.read("modified.txt")).toBe("current worktree\n");
    await expect(f.read("deleted.txt")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(f.read("untracked-at-checkpoint.txt")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await f.read("untracked 'file\nname.txt")).toBe("remove from restore\n");
    expect(await f.read("ignored-but-staged")).toBe("staged despite ignore rule\n");
    expect(await f.read(".env")).toBe("keep secret");
    expect(await readFile(indexPath)).toEqual(index);
  });

  it("protects ignored files that collide with a restored path and supports file–directory changes", async () => {
    const f = await repository();
    await f.write("swap", "was a file");
    const { checkpoint } = await f.checkpoints.create(f.input);
    await f.remove("swap");
    await mkdir(join(f.directory, "swap"));
    await f.write("swap/keep", "ignored content");
    await f.write(".gitignore", "swap/keep\n");
    await expect(f.checkpoints.restore({ checkpointId: checkpoint.id })).rejects.toThrow(/overwrite a file/u);
    expect(await f.read("swap/keep")).toBe("ignored content");
    expect((await f.checkpoints.list(f.input)).checkpoints[0]).toMatchObject({ label: "回滚前自动备份" });

    await f.remove("swap/keep");
    await f.write("swap/replace", "untracked content");
    const { safetyBackup } = await f.checkpoints.restore({ checkpointId: checkpoint.id });
    expect(await f.read("swap")).toBe("was a file");
    await f.checkpoints.restore({ checkpointId: safetyBackup.id });
    expect(await f.read("swap/replace")).toBe("untracked content");
  });

  it("does not follow an ignored symlink when restoring a directory", async () => {
    const f = await repository();
    await mkdir(join(f.directory, "src"));
    await f.write("src/keep", "checkpoint");
    const { checkpoint } = await f.checkpoints.create(f.input);
    await f.remove("src");
    await mkdir(join(f.root, "outside"));
    await writeFile(join(f.root, "outside", "keep"), "outside");
    await symlink(join(f.root, "outside"), join(f.directory, "src"));
    await f.write(".gitignore", "src\n");
    await expect(f.checkpoints.restore({ checkpointId: checkpoint.id })).rejects.toThrow(/overwrite a file/u);
    expect(await readFile(join(f.root, "outside", "keep"), "utf8")).toBe("outside");
  });

  it("protects case-insensitive aliases of ignored files and directories", async ({ skip }) => {
    const f = await repository();
    await f.write("private", "was a file");
    await f.write("secret", "was tracked in the snapshot");
    if (await f.read("SECRET").catch(() => undefined) === undefined) return skip();
    const { checkpoint } = await f.checkpoints.create(f.input);
    await f.remove("secret");
    await f.remove("private");
    await f.write("SECRET", "ignored file");
    await f.write(".gitignore", "SECRET\nPRIVATE/\n");
    await expect(f.checkpoints.restore({ checkpointId: checkpoint.id })).rejects.toThrow(/overwrite a file/u);
    expect(await f.read("SECRET")).toBe("ignored file");

    await f.remove("SECRET");
    await mkdir(join(f.directory, "PRIVATE"));
    await f.write("PRIVATE/token", "ignored directory contents");
    await expect(f.checkpoints.restore({ checkpointId: checkpoint.id })).rejects.toThrow(/overwrite a file/u);
    expect(await f.read("PRIVATE/token")).toBe("ignored directory contents");
  });

  it("restores a linked worktree from a subdirectory and leaves both indexes and HEADs intact", async () => {
    const f = await repository();
    const worktree = join(f.root, "worktree 你好 ' quoted");
    await f.git("worktree", "add", "-qb", "linked", worktree);
    const git = async (...args: string[]) => (await execute("git", ["-C", worktree, ...args])).stdout.trimEnd();
    const file = join(worktree, "folder", "unicode 目录 'file.txt");
    await mkdir(join(worktree, "folder"));
    await writeFile(file, "snapshot contents");
    const { checkpoint } = await f.checkpoints.create({ ...f.input, directory: join(worktree, "folder") });
    await writeFile(file, "staged contents");
    await git("add", "--", file);
    const linkedIndexPath = await git("rev-parse", "--path-format=absolute", "--git-path", "index");
    const primaryIndexPath = join(f.directory, ".git", "index");
    const [linkedIndex, primaryIndex, linkedHead, primaryHead] = await Promise.all([
      readFile(linkedIndexPath), readFile(primaryIndexPath), git("rev-parse", "HEAD"), f.git("rev-parse", "HEAD"),
    ]);
    await f.checkpoints.restore({ checkpointId: checkpoint.id });
    expect(await readFile(file, "utf8")).toBe("snapshot contents");
    expect(await readFile(linkedIndexPath)).toEqual(linkedIndex);
    expect(await readFile(primaryIndexPath)).toEqual(primaryIndex);
    expect(await git("rev-parse", "HEAD")).toBe(linkedHead);
    expect(await f.git("rev-parse", "HEAD")).toBe(primaryHead);
  });

  it("works on an unborn branch with no user index and truncates a UTF-8 patch without losing stats", async () => {
    const f = await repository(false);
    const { checkpoint } = await f.checkpoints.create(f.input);
    expect(checkpoint).toMatchObject({ branch: "main", label: "", summary: "3 files modified" });
    await expect(readFile(join(f.directory, ".git/index"))).rejects.toMatchObject({ code: "ENOENT" });
    await f.write("large.txt", "你好🌍\n".repeat(30_000));
    const result = await f.checkpoints.diff({ checkpointId: checkpoint.id });
    expect(result).toMatchObject({ filesChanged: 1, insertions: 30_000, deletions: 0, truncated: true });
    expect(Buffer.byteLength(result.diff)).toBeLessThanOrEqual(128 * 1024);
    await f.checkpoints.restore({ checkpointId: checkpoint.id });
    await expect(f.read("large.txt")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(f.directory, ".git/index"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await f.git("symbolic-ref", "HEAD")).toBe("refs/heads/main");
  });

  it("enforces both history limits and preserves the restored entry when saving the safety backup", async () => {
    const f = await repository();
    const { checkpoint } = await f.checkpoints.create(f.input);
    const fill = (sessionId: string, count: number) => Array.from({ length: count }, () => ({ ...checkpoint, id: randomUUID(), sessionId }));
    const entries = [ ...fill(f.input.sessionId, 49), checkpoint, ...Array.from({ length: 9 }, (_, index) => fill(`other-${index}`, 50)).flat() ];
    await writeFile(join(f.store, "checkpoints.json"), JSON.stringify(entries));
    await f.write("modified.txt", "new content");
    const checkpoints = f.service();
    const { safetyBackup } = await checkpoints.restore({ checkpointId: checkpoint.id });
    const history = JSON.parse(await readFile(join(f.store, "checkpoints.json"), "utf8")) as typeof entries;
    expect(history).toHaveLength(500);
    const primary = history.filter((record) => record.sessionId === f.input.sessionId);
    expect(primary).toHaveLength(50);
    expect(primary[0]).toEqual(safetyBackup);
    expect(primary.at(-1)).toEqual(checkpoint);
    const extra = await checkpoints.create({ ...f.input, sessionId: "extra" });
    const capped = JSON.parse(await readFile(join(f.store, "checkpoints.json"), "utf8")) as typeof entries;
    expect(capped).toHaveLength(500);
    expect(capped[0]).toEqual(extra.checkpoint);
    expect(capped.at(-1)).toEqual(entries.at(-2));
  });

  it("rejects invalid requests and paths outside a Git checkout", async () => {
    const f = await repository();
    await expect(f.checkpoints.create({ ...f.input, directory: f.root })).rejects.toThrow(/not a git repository/iu);
    await expect(f.checkpoints.create({ ...f.input, hostId: "missing" })).rejects.toThrow(/host not found/u);
    await expect(f.checkpoints.create({ ...f.input, directory: "relative" })).rejects.toThrow(/invalid checkpoint directory/iu);
    await expect(f.checkpoints.list({ sessionId: "" })).rejects.toThrow(/invalid session ID/iu);
    await expect(f.checkpoints.diff({ checkpointId: "missing" })).rejects.toThrow(/checkpoint not found/iu);
  });
});
