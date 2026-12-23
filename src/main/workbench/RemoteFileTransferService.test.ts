import { mkdir, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HostRecord } from "../../shared/contracts";
import type { RemoteCommandRunner, RemoteFileTransport } from "../remote";
import {
  parseRemoteDescription,
  REMOTE_FILE_TRANSFER_LIMIT_BYTES,
  RemoteFileTransferService,
} from "./RemoteFileTransferService";

const host: HostRecord = {
  id: "host-1",
  displayName: "host-b",
  address: "192.0.2.20",
  sshPort: 22,
  username: "root",
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "2026-09-12T00:00:00.000Z",
  updatedAt: "2026-09-12T00:00:00.000Z",
};

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "moshi-transfer-test-"));
});

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await rm(root, { recursive: true, force: true });
});

describe("RemoteFileTransferService", () => {
  it("uploads through a unique remote temporary file and never sends file bytes through command IPC", async () => {
    const source = join(root, "hello world.txt");
    await writeFile(source, "hello");
    const run = vi.fn().mockImplementation(async (_host, argv: string[]) => {
      const marker = argv[3];
      if (marker === "moshi-hub-upload-prepare" || marker === "moshi-hub-upload-finish") {
        return { stdout: "OK\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const uploadFile = vi.fn().mockResolvedValue(undefined);
    const service = new RemoteFileTransferService(
      { run } satisfies RemoteCommandRunner,
      { uploadFile, downloadFile: vi.fn() } satisfies RemoteFileTransport,
      join(root, "cache"),
    );

    await expect(service.upload(host, source, "/srv/project")).resolves.toEqual({
      remotePath: "/srv/project/hello world.txt",
      name: "hello world.txt",
      size: 5,
      kind: "file",
    });
    expect(uploadFile).toHaveBeenCalledOnce();
    expect(uploadFile.mock.calls[0][1]).toBe(source);
    expect(uploadFile.mock.calls[0][2]).toMatch(/^\/srv\/project\/\.moshi-hub-upload-.*\.part$/u);
    expect(run.mock.calls.flatMap((call) => call[1])).not.toContain("hello");
  });

  it("refuses to overwrite an existing remote file", async () => {
    const source = join(root, "README.md");
    await writeFile(source, "hello");
    const run = vi.fn().mockResolvedValue({
      stdout: "ERROR\tEXISTS\n",
      stderr: "",
      exitCode: 0,
    });
    const uploadFile = vi.fn();
    const service = new RemoteFileTransferService(
      { run } satisfies RemoteCommandRunner,
      { uploadFile, downloadFile: vi.fn() } satisfies RemoteFileTransport,
      join(root, "cache"),
    );

    await expect(service.upload(host, source, "/srv/project"))
      .rejects.toThrow("remote entry with this name already exists");
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it("downloads into an isolated cache before exposing a Finder drag token", async () => {
    const run = vi.fn().mockResolvedValue({
      stdout: "OK\tfile\t5\t1789000000\n",
      stderr: "",
      exitCode: 0,
    });
    const downloadFile = vi.fn().mockImplementation(async (_host, _remotePath, localPath) => {
      await writeFile(localPath, "hello");
    });
    const service = new RemoteFileTransferService(
      { run } satisfies RemoteCommandRunner,
      { uploadFile: vi.fn(), downloadFile } satisfies RemoteFileTransport,
      join(root, "cache"),
    );

    const prepared = await service.prepareDrag(host, "/srv/project/README.md");
    expect(prepared).toMatchObject({
      remotePath: "/srv/project/README.md",
      name: "README.md",
      size: 5,
      kind: "file",
    });
    const localPath = service.preparedLocalPath(prepared.token);
    expect(localPath).toBeTruthy();
    await expect(readFile(localPath!, "utf8")).resolves.toBe("hello");
    expect(localPath).not.toContain("/srv/project");
    await service.releasePreparedDrag(prepared.token);
    expect(service.preparedLocalPath(prepared.token)).toBeUndefined();
    await expect(stat(localPath!)).rejects.toMatchObject({ code: "ENOENT" });
    await service.dispose();
  });

  it("removes stale Finder drag files before preparing the first new drag", async () => {
    const cacheDirectory = join(root, "cache");
    const staleDirectory = join(cacheDirectory, "stale-token");
    await mkdir(staleDirectory, { recursive: true });
    await writeFile(join(staleDirectory, "old.bin"), "stale");
    const run = vi.fn().mockResolvedValue({
      stdout: "OK\tfile\t5\t1789000000\n",
      stderr: "",
      exitCode: 0,
    });
    const downloadFile = vi.fn().mockImplementation(async (_host, _remotePath, localPath) => {
      await writeFile(localPath, "hello");
    });
    const service = new RemoteFileTransferService(
      { run } satisfies RemoteCommandRunner,
      { uploadFile: vi.fn(), downloadFile } satisfies RemoteFileTransport,
      cacheDirectory,
    );

    await service.prepareDrag(host, "/srv/project/README.md");

    await expect(stat(staleDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    await service.dispose();
  });

  it("enforces the 4 GB limit from remote metadata", () => {
    expect(() => parseRemoteDescription(
      "/srv/huge.bin",
      `OK\tfile\t${REMOTE_FILE_TRANSFER_LIMIT_BYTES + 1}\t0\n`,
    )).toThrow("4 GB");
  });

  it("uploads nested folders one file at a time and preserves empty folders", async () => {
    const source = join(root, "project folder");
    await mkdir(join(source, "src"), { recursive: true });
    await mkdir(join(source, "empty"));
    await writeFile(join(source, "README.md"), "hello");
    await writeFile(join(source, "src", "index.ts"), "export {};\n");
    const run = vi.fn().mockResolvedValue({ stdout: "OK\n", stderr: "", exitCode: 0 });
    const uploadFile = vi.fn().mockResolvedValue(undefined);
    const service = new RemoteFileTransferService(
      { run } satisfies RemoteCommandRunner,
      { uploadFile, downloadFile: vi.fn() } satisfies RemoteFileTransport,
      join(root, "cache"),
    );

    await expect(service.upload(host, source, "/srv/project")).resolves.toMatchObject({
      remotePath: "/srv/project/project folder",
      name: "project folder",
      size: 16,
      kind: "directory",
    });
    expect(uploadFile).toHaveBeenCalledTimes(2);
    expect(uploadFile.mock.calls.map((call) => call[2])).toEqual(expect.arrayContaining([
      expect.stringMatching(/\.part\/README\.md$/u),
      expect.stringMatching(/\.part\/src\/index\.ts$/u),
    ]));
    const createdPaths = run.mock.calls
      .filter((call) => call[1][3] === "moshi-hub-upload-mkdir")
      .map((call) => call[1].at(-1));
    expect(createdPaths).toEqual(expect.arrayContaining([
      expect.stringMatching(/\.part\/empty$/u),
      expect.stringMatching(/\.part\/src$/u),
    ]));
  });

  it("rejects symbolic links before starting a folder upload", async () => {
    const source = join(root, "folder");
    await mkdir(source);
    await writeFile(join(root, "outside.txt"), "outside");
    await symlink(join(root, "outside.txt"), join(source, "link.txt"));
    const run = vi.fn();
    const uploadFile = vi.fn();
    const service = new RemoteFileTransferService(
      { run } satisfies RemoteCommandRunner,
      { uploadFile, downloadFile: vi.fn() } satisfies RemoteFileTransport,
      join(root, "cache"),
    );

    await expect(service.upload(host, source, "/srv/project")).rejects.toThrow("symbolic link");
    expect(run).not.toHaveBeenCalled();
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it("downloads nested remote folders and preserves their structure", async () => {
    const run = vi.fn().mockImplementation(async (_host, argv: string[]) => {
      if (argv[3] === "moshi-hub-download-describe") {
        const kind = argv.at(-1)?.endsWith("README.md") ? "file" : "directory";
        const size = kind === "file" ? 5 : 0;
        return { stdout: `OK\t${kind}\t${size}\t1789000000\n`, stderr: "", exitCode: 0 };
      }
      const directory = argv.at(-1);
      const stdout = directory === "/srv/tree"
        ? `ENTRY\t${Buffer.from("empty").toString("base64")}\tdirectory\t0\n`
          + `ENTRY\t${Buffer.from("README.md").toString("base64")}\tfile\t5\n`
        : "";
      return { stdout, stderr: "", exitCode: 0 };
    });
    const downloadFile = vi.fn().mockImplementation(async (_host, _remotePath, localPath) => {
      await writeFile(localPath, "hello");
    });
    const service = new RemoteFileTransferService(
      { run } satisfies RemoteCommandRunner,
      { uploadFile: vi.fn(), downloadFile } satisfies RemoteFileTransport,
      join(root, "cache"),
    );
    const destination = join(root, "downloads", "tree");

    await expect(service.download(host, "/srv/tree", destination)).resolves.toMatchObject({
      kind: "directory",
      size: 5,
    });
    await expect(readFile(join(destination, "README.md"), "utf8")).resolves.toBe("hello");
    await expect(readFile(join(destination, "empty"))).rejects.toThrow();
  });
});
