import { execFile, spawn } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HostRecord } from "../../shared/contracts";
import type {
  RemoteCommandOptions,
  RemoteCommandResult,
  RemoteCommandRunner,
  RemoteFileTransport,
} from "../remote";
import { RemoteFileService } from "./RemoteFileService";
import { RemoteFileTransferService } from "./RemoteFileTransferService";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, lstat: vi.fn(fs.lstat), stat: vi.fn(fs.stat) };
});

const host = {
  id: "local-integration",
  displayName: "local-integration",
  address: "127.0.0.1",
  sshPort: 22,
  username: "test",
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "2026-09-14T00:00:00.000Z",
  updatedAt: "2026-09-14T00:00:00.000Z",
} satisfies HostRecord;

const runner: RemoteCommandRunner = {
  run(_host, argv, options = {}): Promise<RemoteCommandResult> {
    return runLocal(argv, options);
  },
};

const transport: RemoteFileTransport = {
  async uploadFile(_host, localPath, remotePath) {
    await copyFile(localPath, remotePath);
  },
  async downloadFile(_host, remotePath, localPath) {
    await copyFile(remotePath, localPath);
  },
};

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "moshi-file-operations-integration-"));
});

afterEach(async () => {
  vi.mocked(lstat).mockReset();
  vi.mocked(stat).mockReset();
  await rm(root, { recursive: true, force: true });
});

describe("remote file operations through their real shell protocol", () => {
  it("keeps a leading U+FEFF distinct from a plain filename in listings and streamed downloads", async () => {
    const source = join(root, "source");
    const target = join(root, "target");
    await mkdir(source);
    await writeFile(join(source, "\uFEFF.env"), "prefixed");
    await writeFile(join(source, ".env"), "plain");
    const listing = await new RemoteFileService(runner, "local").list(host, source);
    expect(listing.entries.map(({ name }) => name).sort()).toEqual([".env", "\uFEFF.env"]);
    const transfers = new RemoteFileTransferService({
      ...runner, spawnStream: async (_host, argv) => spawn(argv[0], argv.slice(1)),
    }, transport, join(root, "cache"));
    await transfers.download(host, source, target);
    expect(await readFile(join(target, "\uFEFF.env"), "utf8")).toBe("prefixed");
    expect(await readFile(join(target, ".env"), "utf8")).toBe("plain");
  });

  it("streams a thousand files with one metadata read and one bounded binary stream", async () => {
    const source = join(root, "source");
    const target = join(root, "target");
    await mkdir(source);
    await mkdir(join(source, "empty"));
    await mkdir(join(source, ".nested"));
    const binary = Buffer.alloc(320_000, 0x0a);
    binary.write("DONE\nUP\nENTRY\t\0\n");
    await writeFile(join(source, ".nested", "中文.bin"), binary);
    for (let i = 0; i < 1_000; i += 50) {
      await Promise.all(Array.from({ length: 50 }, (_, j) => writeFile(join(source, String(i + j)), String(i + j))));
    }
    const run = vi.fn(runner.run);
    const spawnStream = vi.fn(async (_host, argv: readonly string[]) => spawn(argv[0], argv.slice(1)));
    const downloadFile = vi.fn();
    const transfers = new RemoteFileTransferService({ run, spawnStream }, { ...transport, downloadFile }, join(root, "cache"));
    expect((await transfers.download(host, source, target)).size).toBe(binary.length + 2890);
    expect(run).toHaveBeenCalledOnce();
    expect(spawnStream).toHaveBeenCalledOnce();
    expect(downloadFile).not.toHaveBeenCalled();
    expect(await readdir(target)).toHaveLength(1002);
    expect(await readdir(join(target, "empty"))).toEqual([]);
    expect((await readFile(join(target, ".nested", "中文.bin"))).equals(binary)).toBe(true);
    expect(await readFile(join(target, "999"), "utf8")).toBe("999");
  }, 20_000);

  it("enforces stream budgets and link rejection before publishing any partial directory", async () => {
    const source = join(root, "source");
    const target = join(root, "target");
    await mkdir(join(source, "sub"), { recursive: true });
    await writeFile(join(source, "sub", "x"), "abc");
    const transfers = new RemoteFileTransferService({
      ...runner, spawnStream: async (_host, argv) => spawn(argv[0], argv.slice(1)),
    }, transport, join(root, "cache"));
    for (const limits of [{ maximumBytes: 2 }, { maximumEntries: 1 }, { maximumDepth: 1 }]) {
      await expect(transfers.download(host, source, target, { fileOnly: false, maximumBytes: 100, ...limits })).rejects.toThrow();
      expect(await readdir(root)).toEqual(["source"]);
    }
    await symlink(root, join(source, "link"));
    await expect(transfers.download(host, source, target)).rejects.toThrow("symbolic link");
    await expect(transfers.download(host, join(source, "link") + "/", target)).rejects.toThrow("Symbolic links");
    expect(await readdir(root)).toEqual(["source"]);
  });

  it("kills an interrupted stream and removes partial data without retrying", async () => {
    const source = join(root, "source");
    await mkdir(source);
    const controller = new AbortController();
    const downloadFile = vi.fn();
    const transfers = new RemoteFileTransferService({
      ...runner,
      spawnStream: async () => {
        const child = spawn("sh", ["-c", "printf 'ENTRY\\teA==\\tfile\\t4\\na'; exec sleep 20"]);
        child.stdout.once("readable", () => controller.abort());
        return child;
      },
    }, { ...transport, downloadFile }, join(root, "cache"));
    await expect(transfers.download(host, source, join(root, "target"), undefined, controller.signal)).rejects.toThrow();
    expect(downloadFile).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual(["source"]);
  });

  it.each(["truncated", "traversal", "unsupported", "failed"])("only falls back on a clean capability miss (%s)", async mode => {
    const source = join(root, "source");
    const target = join(root, "target");
    await mkdir(source);
    await writeFile(join(source, "x"), "data");
    const name = Buffer.from(mode === "traversal" ? "../escape" : "x").toString("base64");
    const transfers = new RemoteFileTransferService({
      ...runner,
      spawnStream: async () => spawn("sh", ["-c", mode === "unsupported" ? "printf 'UNSUPPORTED\\n'"
        : mode === "failed" ? "printf 'DONE\\n'; exit 2"
        : `printf 'ENTRY\\t${name}\\tfile\\t4\\na'`]),
    }, transport, join(root, "cache"));
    const result = transfers.download(host, source, target);
    if (mode === "unsupported") {
      await expect(result).resolves.toMatchObject({ size: 4 });
      expect(await readFile(join(target, "x"), "utf8")).toBe("data");
    } else {
      await expect(result).rejects.toThrow();
      expect(await readdir(root)).toEqual(["source"]);
    }
  });

  it("invalidates remote pages when an external symlink target changes sort groups", async () => {
    const folder = join(root, "folder");
    const target = join(root, "elsewhere");
    await mkdir(folder);
    await mkdir(target);
    await symlink(target, join(folder, "a"));
    await writeFile(join(folder, "b"), "");
    const files = new RemoteFileService(runner, "local");
    const first = await files.list(host, folder, { pageSize: 1 });
    expect(first.entries).toMatchObject([{ name: "a", kind: "directory", symbolicLink: true }]);
    expect(first.nextCursor).toBeTruthy();
    await rm(target, { recursive: true });
    await expect(files.list(host, folder, { cursor: first.nextCursor })).rejects.toThrow("changed");
    const refreshed = await files.list(host, folder, { pageSize: 1 });
    await mkdir(target);
    await expect(files.list(host, folder, { cursor: refreshed.nextCursor })).rejects.toThrow("changed");
  });

  it("keeps local pages stable when collating equal names finish metadata reads in opposite orders", async () => {
    await writeFile(join(root, "file1"), "one");
    await writeFile(join(root, "file01"), "two");
    const files = new RemoteFileService(runner, host.username);
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let last = "file01";
    let release!: () => void;
    vi.mocked(lstat).mockImplementation(async path => {
      if (String(path).endsWith(last)) await new Promise<void>(resolve => { release = resolve; });
      else setImmediate(() => release());
      return fs.lstat(path);
    });
    const first = await files.list(host, root, { pageSize: 1 });
    expect(first.entries[0].name).toBe("file01");
    last = "file1";
    const second = await files.list(host, root, { cursor: first.nextCursor });
    expect(second.entries.map(({ name }) => name)).toEqual(["file1"]);
  });

  it("stops local metadata batches and link target reads immediately on abort", async () => {
    await Promise.all(Array.from({ length: 65 }, (_, index) => symlink("missing", join(root, String(index)))));
    const files = new RemoteFileService(runner, host.username);
    const controller = new AbortController();
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(lstat).mockImplementationOnce(async path => {
      controller.abort();
      return fs.lstat(path);
    });
    await expect(files.list(host, root, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(lstat).toHaveBeenCalledOnce();
    expect(stat).not.toHaveBeenCalled();
  });

  it("keeps the default listing bounded but can page beyond entry 5000 in natural order", async () => {
    await runLocal(["python3", "-c", "import os,sys; os.chdir(sys.argv[1]); [open(str(i),'wb').close() for i in range(5002)]", root], {});
    const run = vi.fn(runner.run);
    const files = new RemoteFileService({ run });
    const legacy = await files.list(host, root);
    expect(legacy.entries).toHaveLength(5000);
    expect(legacy.truncated).toBe(true);
    expect(run).toHaveBeenCalledOnce();
    const first = await files.list(host, root, { pageSize: 5000 });
    expect(first.nextCursor).toBeTruthy();
    expect(first.entries.at(-1)?.name).toBe("4999");
    const second = await files.list(host, root, { cursor: first.nextCursor });
    expect(second.entries.map(entry => entry.name)).toEqual(["5000", "5001"]);
    expect(second.nextCursor).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(3);
  }, 20_000);

  it.each([true, false])("pages hidden files and symbolic links, detecting changes (Python %s)", async python => {
    const commands: string[][] = [];
    const files = new RemoteFileService({ run: (h, argv, opts) => {
      const args = [...argv];
      // Fail if the Python path falls through to per-entry shell commands.
      args[2] = python ? args[2].replace("resolved=$(pwd -P)", "exit 97")
        : args[2].replace("if command -v python3", "if false && command -v python3");
      commands.push(args);
      return runner.run(h, args, opts);
    } });
    await mkdir(join(root, "folder"));
    await symlink("folder", join(root, "alias"));
    await symlink("missing", join(root, "broken"));
    await writeFile(join(root, ".中文\tname"), "abc");
    const pages = await Promise.all([files.list(host, root, { pageSize: 2 }), files.list(host, root, { pageSize: 2 })]);
    expect(commands).toHaveLength(1);
    const first = pages[0];
    expect(first.entries).toMatchObject([
      { name: "alias", kind: "directory", symbolicLink: true },
      { name: "folder", kind: "directory", symbolicLink: false },
    ]);
    expect(first.nextCursor).toBeTruthy();
    const second = await files.list(host, root, { pageSize: 2, cursor: first.nextCursor });
    expect(second.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "broken", kind: "other", symbolicLink: true }),
      expect.objectContaining({ name: ".中文\tname", kind: "file", size: 3 }),
    ]));
    expect(second.nextCursor).toBeUndefined();
    await writeFile(join(root, "extra"), "new");
    await expect(files.list(host, root, { cursor: first.nextCursor })).rejects.toThrow("changed");
  });

  it("resolves terminal paths to the host's regular files, relative to a directory and to home", async () => {
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "a b.ts"), "x");
    await writeFile(join(root, "top.txt"), "x");
    const files = new RemoteFileService(runner);
    const found = await files.resolveFiles(host, join(root, "src"), [
      "a b.ts", "../top.txt", "../src", "missing.ts", "-n", "../src/../src/a b.ts",
    ]);
    const real = await import("node:fs/promises").then(({ realpath }) => realpath(root));
    expect(found).toEqual({
      "a b.ts": `${real}/src/a b.ts`,
      "../top.txt": `${real}/top.txt`,
      "../src/../src/a b.ts": `${real}/src/a b.ts`,
    });
    // Home stands in for a directory that is gone; `~/` reads the host's home.
    const home = process.env.HOME!;
    const fromHome = await files.resolveFiles(host, join(root, "gone"), [`~/${join(root, "top.txt").slice(home.length + 1)}`]);
    if (root.startsWith(`${home}/`)) expect(Object.values(fromHome)).toEqual([`${real}/top.txt`]);
  });

  it("uploads, downloads, and recursively deletes an isolated folder", async () => {
    const localSourceParent = join(root, "source");
    const localSource = join(localSourceParent, "sample folder");
    const remoteRoot = join(root, "remote");
    const localDownloads = join(root, "downloads");
    await mkdir(join(localSource, "nested"), { recursive: true });
    await mkdir(join(localSource, "empty"));
    await mkdir(remoteRoot);
    await mkdir(localDownloads);
    await writeFile(join(localSource, "README.md"), "hello\n");
    await writeFile(join(localSource, "nested", "data.txt"), "world\n");
    const transfers = new RemoteFileTransferService(runner, transport, join(root, "cache"));
    const files = new RemoteFileService(runner);

    const uploaded = await transfers.upload(host, localSource, remoteRoot);
    expect(uploaded).toMatchObject({ kind: "directory", size: 12 });
    await expect(readFile(join(remoteRoot, "sample folder", "nested", "data.txt"), "utf8"))
      .resolves.toBe("world\n");

    const downloadedPath = join(localDownloads, "sample folder");
    const downloaded = await transfers.download(host, uploaded.remotePath, downloadedPath);
    expect(downloaded).toMatchObject({ kind: "directory", size: 12 });
    await expect(readFile(join(downloadedPath, "README.md"), "utf8")).resolves.toBe("hello\n");
    await expect(stat(join(downloadedPath, "empty"))).resolves.toMatchObject({});

    const remoteFile = join(remoteRoot, "delete-me.txt");
    await writeFile(remoteFile, "temporary\n");
    await expect(files.remove(host, remoteFile)).resolves.toMatchObject({ kind: "file" });
    await expect(stat(remoteFile)).rejects.toMatchObject({ code: "ENOENT" });

    await expect(files.remove(host, uploaded.remotePath)).resolves.toMatchObject({
      kind: "directory",
    });
    await expect(stat(uploaded.remotePath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

function runLocal(
  argv: readonly string[],
  options: RemoteCommandOptions,
): Promise<RemoteCommandResult> {
  return new Promise((resolve, reject) => {
    execFile(
      argv[0],
      [...argv.slice(1)],
      {
        encoding: "utf8",
        timeout: options.timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout, stderr, exitCode: 0 });
      },
    );
  });
}
