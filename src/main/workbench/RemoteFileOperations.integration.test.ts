import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { HostRecord } from "../../shared/contracts";
import type {
  RemoteCommandOptions,
  RemoteCommandResult,
  RemoteCommandRunner,
  RemoteFileTransport,
} from "../remote";
import { RemoteFileService } from "./RemoteFileService";
import { RemoteFileTransferService } from "./RemoteFileTransferService";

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
  await rm(root, { recursive: true, force: true });
});

describe("remote file operations through their real shell protocol", () => {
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
