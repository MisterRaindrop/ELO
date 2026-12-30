import { execFile, spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteCommandRunner, RemoteFileTransport, RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";
import { RemoteFileTransferService } from "./RemoteFileTransferService";
import { scanUploadFolder, streamFolderUpload } from "./remote-folder-upload-stream";

const host = { id: "box" } as HostRecord;
const exec = promisify(execFile);
let home: string;
let source: string;
const jobs: Promise<unknown>[] = [];

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "elo home-")));
  source = join(home, "中文 ' $src");
  await mkdir(source);
});
afterEach(async () => {
  await Promise.allSettled(jobs.splice(0));
  await rm(home, { recursive: true, force: true });
});

function fixture(spawner?: RemoteProcessSpawner["spawnStream"]) {
  const run = vi.fn<RemoteCommandRunner["run"]>(async (_host, argv, options) => {
    const job = exec(argv[0], argv.slice(1), { env: { ...process.env, HOME: home }, signal: options?.signal });
    jobs.push(job);
    return { ...await job, exitCode: 0 };
  });
  const spawnStream = vi.fn<RemoteProcessSpawner["spawnStream"]>(spawner ?? (async (_host, argv) => spawn(argv[0], argv.slice(1))));
  const uploadFile = vi.fn<RemoteFileTransport["uploadFile"]>(async (_host, local, remote, options) => {
    await copyFile(local, remote);
    const size = (await stat(local)).size;
    options?.onProgress?.(size, size);
  });
  const transfers = new RemoteFileTransferService({ run, spawnStream }, { uploadFile, downloadFile: vi.fn() }, join(home, "cache"));
  return { transfers, uploadFile, spawnStream, run };
}

describe.skipIf(process.platform === "win32")("attachment transfer over a single binary stream", () => {
  it.each([true, false])("preserves binary frames and empty folders with identical filtering and totals (Python %s)", async (supported) => {
    const { transfers, spawnStream, uploadFile } = fixture(supported ? undefined :
      async (_host, argv) => spawn("/bin/sh", argv.slice(1), { env: { PATH: "/unavailable" } }));
    const data = Buffer.alloc(500_000, "\0\nDONE\nUP\n");
    await mkdir(join(source, "nested", "empty"), { recursive: true });
    await writeFile(join(source, "nested", "图片 'µ"), data);
    await writeFile(join(source, "zero"), "");
    await writeFile(join(source, ".keep"), "abc");
    for (const name of [".DS_Store", "._test", "Thumbs.db"]) await writeFile(join(source, name), "ignored");
    for (const name of [".git", "node_modules"]) await mkdir(join(source, name));
    await symlink(home, join(source, "link"));
    await exec("mkfifo", [join(source, "pipe")]);
    const onProgress = vi.fn();
    const uploaded = await transfers.uploadAttachment(host, source, { onProgress });
    expect(uploaded).toMatchObject({ size: data.length + 3, fileCount: 3, entryCount: 5, skippedCount: 7 });
    expect(spawnStream).toHaveBeenCalledTimes(1);
    expect(uploadFile).toHaveBeenCalledTimes(supported ? 0 : 3);
    expect(await readFile(join(uploaded.remotePath, "nested", "图片 'µ"))).toEqual(data);
    expect(await readdir(join(uploaded.remotePath, "nested", "empty"))).toEqual([]);
    expect((await readdir(uploaded.remotePath)).sort()).toEqual([".keep", "nested", "zero"]);
    expect(onProgress).toHaveBeenLastCalledWith(data.length + 3, data.length + 3, 5, 5);
    const sent = onProgress.mock.calls.map(([n]) => n);
    expect(sent).toEqual([...sent].sort((a, b) => a - b));
  });

  it("streams many small workbench files without dropping the strict workbench manifest", async () => {
    const { transfers, spawnStream, uploadFile } = fixture();
    const remote = join(home, "remote");
    await mkdir(remote);
    await mkdir(join(source, ".git"));
    await writeFile(join(source, ".git", "config"), "config");
    await writeFile(join(source, ".DS_Store"), "original");
    for (let i = 0; i < 128; i++) await writeFile(join(source, "file" + i), String(i));
    const { remotePath } = await transfers.upload(host, source, remote);
    expect(spawnStream).toHaveBeenCalledTimes(1);
    expect(uploadFile).not.toHaveBeenCalled();
    expect(await readFile(join(remotePath, ".git", "config"), "utf8")).toBe("config");
    expect(await readFile(join(remotePath, ".DS_Store"), "utf8")).toBe("original");
    expect(await readdir(remotePath)).toHaveLength(130);
  });

  it("refuses symlinked staging roots without touching the target", async () => {
    const { transfers, spawnStream } = fixture();
    await mkdir(join(home, ".moshi"));
    await symlink(source, join(home, ".moshi", "attachments"));
    await expect(transfers.uploadAttachment(host, source)).rejects.toThrow();
    expect(spawnStream).not.toHaveBeenCalled();
    expect(await readdir(source)).toEqual([]);
  });

  it("aborts while waiting for READY and cleans an empty .part directory", async () => {
    const controller = new AbortController();
    const { transfers, uploadFile, run } = fixture(async () => {
      const process = spawn("sleep", ["30"]);
      setTimeout(() => controller.abort(), 20);
      return process;
    });
    await expect(transfers.uploadAttachment(host, source, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(uploadFile).not.toHaveBeenCalled();
    const temporary = run.mock.calls.find(([, args]) => args[3] === "moshi-hub-upload-cleanup")![1][4];
    await expect(stat(temporary)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("expands HOME, publishes single files in separate private batches and prunes only old owned directories", async () => {
    const { transfers, uploadFile } = fixture();
    const file = join(source, "foo.txt");
    await writeFile(file, "two");
    const root = join(home, ".moshi", "attachments");
    const old = join(root, "elo-00000000-0000-4000-8000-000000000000");
    const other = join(root, "unrelated");
    await mkdir(old, { recursive: true });
    await mkdir(other);
    await utimes(old, 1, 1);
    await utimes(other, 1, 1);
    await symlink(other, join(root, "elo-00000000-0000-4000-8000-000000000001"));
    const onProgress = vi.fn();
    const first = await transfers.uploadAttachment(host, file, { onProgress });
    const second = await transfers.uploadAttachment(host, file);
    await Promise.all(jobs);
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    expect(first.remotePath.startsWith(root + "/elo-")).toBe(true);
    expect(first.remotePath).not.toBe(second.remotePath);
    expect(await readFile(first.remotePath, "utf8")).toBe("two");
    expect(uploadFile.mock.calls[0][2]).toMatch(/\.part$/u);
    expect(onProgress).toHaveBeenCalledWith(3, 3, 0, 1);
    await expect(stat(old)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readdir(root)).length).toBe(4);
    expect(await readdir(other)).toEqual([]);
  });

  it("does not publish a changed file and removes the partial upload", async () => {
    const { transfers, uploadFile } = fixture();
    const path = join(source, "moving.txt");
    await writeFile(path, "before");
    uploadFile.mockImplementationOnce(async (_host, local, remote) => {
      await copyFile(local, remote);
      await writeFile(local, "after");
    });
    await expect(transfers.uploadAttachment(host, path)).rejects.toThrow("changed");
    await expect(stat(uploadFile.mock.calls[0][2])).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["cancel", "broken", "changed"])("never retries a started stream and cleans partial trees on %s", async (mode) => {
    const abort = new AbortController();
    const path = join(source, "large");
    await writeFile(path, Buffer.alloc(2 ** 20));
    const { transfers, uploadFile, run } = fixture(async (_host, argv) => {
      if (mode === "changed") {
        await rm(path);
        await symlink(home, path);
      }
      if (mode === "broken") return spawn("sh", ["-c", "echo READY; cat >/dev/null; echo UNSUPPORTED"]);
      return spawn(argv[0], argv.slice(1));
    });
    await expect(transfers.uploadAttachment(host, source, {
      signal: abort.signal, onProgress: (n) => { if (mode === "cancel" && n) abort.abort(); },
    })).rejects.toThrow();
    expect(uploadFile).not.toHaveBeenCalled();
    const cleanup = run.mock.calls.find(([, args]) => args[3] === "moshi-hub-upload-cleanup");
    expect(cleanup).toBeDefined();
    await expect(stat(cleanup![1][4])).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects traversal, existing links, unbalanced frames and short bodies at the receiver", async () => {
    const target = join(home, "target");
    await mkdir(target);
    await symlink(source, join(target, "link"));
    const plan = await scanUploadFolder(source, "attachment");
    const { spawnStream } = fixture();
    await streamFolderUpload(spawnStream, host, target, plan);
    const [, argv] = spawnStream.mock.calls[0];
    const bad = ["DIR Li4=\nUP\n", "DIR YS9i\nUP\n", "DIR bGluaw==\nUP\n", "UP\n", "FILE eA== 100\nabc", "DIR eQ==\n",
      "DIR YQ==\n".repeat(65) + "UP\n".repeat(65)];
    for (const frame of bad) {
      const child = spawn(argv[0], argv.slice(1));
      child.stdin.on("error", () => undefined);
      child.stdin.end(frame + "DONE\n");
      expect(await new Promise((resolve) => child.on("close", resolve))).not.toBe(0);
    }
    expect(await readdir(source)).toEqual([]);
  });
});
