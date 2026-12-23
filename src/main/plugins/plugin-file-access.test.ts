import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteCommandRunner } from "../remote";
import { LocalFileAccess, SshFileAccess, type PluginFileAccess } from "./plugin-file-access";
import { PluginRemoteService } from "./plugin-remote-service";

/** Runs the "remote" argv here with HOME pointed at a temporary directory, as ssh would run it there. */
function localRunner(home: string): RemoteCommandRunner {
  return {
    run: (_host, argv) => new Promise((resolve, reject) => {
      execFile(argv[0]!, argv.slice(1), { env: { ...process.env, HOME: home }, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(error); else resolve({ stdout, stderr, exitCode: 0 });
      });
    }),
  };
}

let home: string;
let accesses: Array<[string, PluginFileAccess]>;

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "moshi-plugin-ssh-")));
  mkdirSync(join(home, ".claude/projects/p"), { recursive: true });
  writeFileSync(join(home, ".claude/projects/p/a.jsonl"), "第一行\n{\"x\":1}\n");
  mkdirSync(join(home, "secret"));
  symlinkSync(join(home, "secret"), join(home, ".claude/projects/p/link"));
  accesses = [["local", new LocalFileAccess(home)], ["ssh", new SshFileAccess(localRunner(home), { id: "h" } as HostRecord)]];
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("file access over ssh behaves like this Mac's", () => {
  const indexes = process.platform === "win32" ? [0] : [0, 1];
  it.each(indexes)("home, stat, realpath, list, read and grep (%s)", async (index) => {
    const [, access] = accesses[index]!;
    expect(await access.home()).toEqual({ home, realHome: home });
    const file = join(home, ".claude/projects/p/a.jsonl");
    expect(await access.stat(file)).toMatchObject({ path: file, kind: "file", size: Buffer.byteLength("第一行\n{\"x\":1}\n") });
    expect(await access.stat(join(home, "missing"))).toBeUndefined();
    expect(await access.realpath(join(home, ".claude/projects/p/link"))).toBe(join(home, "secret"));
    expect(await access.realpath(join(home, "missing"))).toBeUndefined();
    const listed = await access.list(join(home, ".claude"), { recursive: true, limit: 10 });
    expect(listed.entries.map((entry) => entry.path.slice(home.length).replace(/\\/gu, "/"))).toEqual(["/.claude/projects", "/.claude/projects/p", "/.claude/projects/p/a.jsonl"]);
    expect((await access.list(join(home, ".claude"), { recursive: true, limit: 2 })).truncated).toBe(true);
    const read = await access.read(file, 3, 6);
    expect(read.bytes.toString("utf8")).toBe("一行");
    expect(await access.grepLines(file, ["\"x\""], 1000)).toEqual(["{\"x\":1}"]);
  });

  it.each(indexes)("continues after a huge nonmatch and stops at a huge match (%s)", async (index) => {
    const [, access] = accesses[index]!;
    const file = join(home, ".claude/projects/p/large.jsonl");
    const huge = "x".repeat(2 * 1024 * 1024);
    writeFileSync(file, `keep first\r\n${huge}\nkeep 第二\n${huge}keep\nkeep last`);
    expect(await access.grepLines(file, ["keep"], 50)).toEqual(["keep first", "keep 第二"]);
    writeFileSync(file, `${"x".repeat(65534)}keep\nkeep last`);
    expect(await access.grepLines(file, ["keep"], 20)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("scopes the same way through ssh", async () => {
    const service = new PluginRemoteService(async () => accesses[1]![1]);
    expect(await service.readFile(["~/.claude/projects/**"], { hostId: "h", path: "~/.claude/projects/p/a.jsonl", maxBytes: 4 })).toMatchObject({ data: "第", bytesRead: 3 });
    await expect(service.list(["~/.claude/projects/**"], { hostId: "h", path: "~/.claude/projects/p/link" })).rejects.toMatchObject({ code: "capability_denied" });
  });
});
