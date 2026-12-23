import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { serializeRemoteArgv, type RemoteCommandRunner } from "../remote";
import { hostRoutedRunner, LocalCommandRunner } from "../remote/local-runner";
import { MobileFileSearch } from "./mobile-file-search";

const execute = promisify(execFile);
const host = { id: "mac", address: "127.0.0.1" } as HostRecord;
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "moshi-file-search-")));
  directories.push(root);
  const directory = join(root, "project ' $(literal)");
  await mkdir(directory);
  return { root, directory, input: { hostId: host.id, directory } };
}

function searchWith(runner: RemoteCommandRunner = new LocalCommandRunner()) {
  return new MobileFileSearch(runner, (id) => id === host.id ? host : undefined);
}

describe("mobile file search", () => {
  it("searches the Git index and unignored files relative to the requested subdirectory", async () => {
    const { directory } = await fixture();
    const git = (...args: string[]) => execute("git", ["-C", directory, ...args]);
    await git("init", "--quiet");
    const nested = join(directory, "nested");
    await mkdir(nested);
    await writeFile(join(directory, ".gitignore"), "ignored*\n");
    await writeFile(join(directory, "match outside"), "");
    await writeFile(join(nested, "ignored match"), "");
    await writeFile(join(nested, "match tracked"), "");
    await writeFile(join(nested, "match untracked\nnext line"), "");
    await git("add", "--", "nested/match tracked");
    expect(await searchWith().search({ hostId: host.id, directory: nested, query: "MATCH" })).toEqual({
      files: ["match tracked", "match untracked\nnext line"].map((name) => ({ path: join(nested, name), relativePath: name, name })),
    });
  });

  it("ranks exact, prefix, substring and subsequence matches and searches across path segments", async () => {
    const { directory, input } = await fixture();
    await mkdir(join(directory, "src"));
    for (const name of ["azb.txt", "cab.txt", "abacus.txt", "ab", "nomatch"]) await writeFile(join(directory, "src", name), "");
    const search = searchWith();
    const result = await search.search({ ...input, query: "  AB  " });
    expect(result.files.map(({ relativePath }) => relativePath)).toEqual(["src/ab", "src/abacus.txt", "src/cab.txt", "src/azb.txt"]);
    expect(await search.search({ ...input, query: "rc/aba", limit: 1 })).toEqual({
      files: [{ path: join(directory, "src", "abacus.txt"), relativePath: "src/abacus.txt", name: "abacus.txt" }],
    });
  });

  it("prunes build and metadata directories and searches only six levels without following symlinks", async () => {
    const { directory, input, root } = await fixture();
    for (const name of [".git", "node_modules", ".build", "DerivedData", "dist", "target"]) {
      await mkdir(join(directory, name));
      await writeFile(join(directory, name, "needle"), "");
    }
    const deep = join(directory, "one", "two", "three", "four", "five", "six");
    await mkdir(deep, { recursive: true });
    await writeFile(join(deep, "needle below depth"), "");
    await writeFile(join(deep, "..", "needle at depth"), "");
    await writeFile(join(root, "needle outside"), "");
    await symlink(root, join(directory, "linked"));
    expect((await searchWith().search({ ...input, query: "needle" })).files.map(({ relativePath }) => relativePath))
      .toEqual(["one/two/three/four/five/needle at depth"]);
  });

  it("applies the 5,000-entry walk budget to directories as well as files", async () => {
    const { root, directory, input } = await fixture();
    await mkdir(join(directory, "folder"));
    await writeFile(join(directory, "needle"), "");
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "find"), String.raw`#!/bin/bash
for ((index = 0; index < 4999; ++index)); do printf './folder\0'; done
printf './needle\0./folder/needle\0'
`, { mode: 0o700 });
    await writeFile(join(directory, "folder", "needle"), "");
    const runner: RemoteCommandRunner = {
      run: async (_host, [file, ...args]) => ({
        ...await execute(file, args, { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }), exitCode: 0,
      }),
    };
    expect((await searchWith(runner).search({ ...input, query: "needle" })).files.map(({ relativePath }) => relativePath)).toEqual(["needle"]);
  });

  it("defaults to 40 results, caps limits at 100, and validates requests", async () => {
    const { directory, input } = await fixture();
    await Promise.all(Array.from({ length: 110 }, (_, index) => writeFile(join(directory, `file-${index}`), "")));
    const search = searchWith();
    expect((await search.search({ ...input, query: "file" })).files).toHaveLength(40);
    expect((await search.search({ ...input, query: "file", limit: 500 })).files).toHaveLength(100);
    expect(await search.search({ ...input, query: " " })).toEqual({ files: [] });
    await expect(search.search({ ...input, query: 9 })).rejects.toThrow(/invalid file search query/iu);
    await expect(search.search({ ...input, query: "file", limit: 0 })).rejects.toThrow(/invalid file search limit/iu);
    await expect(search.search({ ...input, query: "file", directory: "relative" })).rejects.toThrow(/invalid file search directory/iu);
    await expect(search.search({ ...input, query: "file", hostId: "missing" })).rejects.toThrow(/host not found/iu);
  });

  it("uses the selected SSH host with the same argv serialization as the remote runner", async () => {
    const { directory, input } = await fixture();
    await writeFile(join(directory, "--name"), "");
    const remote = { ...host, id: "ssh", address: "example.test" };
    const localRun = vi.fn<RemoteCommandRunner["run"]>();
    const remoteRun = vi.fn<RemoteCommandRunner["run"]>(async (_host, argv) => ({
      ...await execute("/bin/sh", ["-c", serializeRemoteArgv(argv)]), exitCode: 0,
    }));
    const search = new MobileFileSearch(hostRoutedRunner({ run: remoteRun }, { run: localRun }, (target) => target.id === host.id),
      (id) => id === remote.id ? remote : undefined);
    expect(await search.search({ ...input, hostId: remote.id, query: "--name" })).toEqual({
      files: [{ path: join(directory, "--name"), relativePath: "--name", name: "--name" }],
    });
    expect(remoteRun).toHaveBeenCalledExactlyOnceWith(remote, expect.arrayContaining([directory]), expect.anything());
    expect(localRun).not.toHaveBeenCalled();
  });
});
