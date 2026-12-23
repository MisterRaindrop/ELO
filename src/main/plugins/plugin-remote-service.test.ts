import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalFileAccess } from "./plugin-file-access";
import { completeUtf8Length, PluginRemoteService } from "./plugin-remote-service";

const globs = ["~/.claude/projects/**", "~/.codex/sessions/**"];
let home: string;
let service: PluginRemoteService;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "moshi-plugin-home-")));
  mkdirSync(join(home, ".claude/projects/p"), { recursive: true });
  mkdirSync(join(home, ".codex/sessions/2026/11/19"), { recursive: true });
  mkdirSync(join(home, ".ssh"));
  writeFileSync(join(home, ".ssh/id_rsa"), "SECRET");
  writeFileSync(join(home, ".claude/settings.json"), "{}");
  const access = new LocalFileAccess(home);
  service = new PluginRemoteService(async () => access);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("remote.list and remote.readFile on this Mac", () => {
  it("lists only under the declared paths and never follows links", async () => {
    writeFileSync(join(home, ".claude/projects/p/a.jsonl"), "{}\n");
    symlinkSync(join(home, ".ssh"), join(home, ".claude/projects/p/keys"));
    const listed = await service.list(globs, { hostId: "local", path: "~/.claude/projects", recursive: true });
    expect(listed.entries.map((entry) => entry.path.slice(home.length))).toEqual(["/.claude/projects/p", "/.claude/projects/p/a.jsonl"]);
    expect(listed.entries[1]).toMatchObject({ kind: "file", size: 3 });
    expect(typeof listed.entries[1]!.inode).toBe("number");
    await expect(service.list(globs, { hostId: "local", path: "~/.claude" })).rejects.toMatchObject({ code: "capability_denied" });
  });

  it("refuses paths outside the declared globs, through .. or a link", async () => {
    await expect(service.readFile(globs, { hostId: "local", path: "~/.ssh/id_rsa" })).rejects.toMatchObject({ code: "capability_denied" });
    await expect(service.readFile(globs, { hostId: "local", path: "~/.claude/projects/../../.ssh/id_rsa" })).rejects.toMatchObject({ code: "capability_denied" });
    await expect(service.readFile(globs, { hostId: "local", path: "~/.claude/settings.json" })).rejects.toMatchObject({ code: "capability_denied" });
    symlinkSync(join(home, ".ssh/id_rsa"), join(home, ".claude/projects/p/link.jsonl"));
    await expect(service.readFile(globs, { hostId: "local", path: "~/.claude/projects/p/link.jsonl" })).rejects.toMatchObject({ code: "capability_denied" });
    await expect(service.readFile(globs, { hostId: "local", path: "relative.jsonl" })).rejects.toMatchObject({ code: "invalid_params" });
  });

  it("reads from an offset and leaves a cut character for the next call", async () => {
    const path = join(home, ".codex/sessions/2026/11/19/r.jsonl");
    writeFileSync(path, "ab编译cd");
    const first = await service.readFile(globs, { hostId: "local", path, maxBytes: 4 });
    expect(first).toMatchObject({ data: "ab", bytesRead: 2, size: 10, eof: false });
    const second = await service.readFile(globs, { hostId: "local", path, offset: 2, maxBytes: 6 });
    expect(second).toMatchObject({ data: "编译", bytesRead: 6, eof: false });
    const rest = await service.readFile(globs, { hostId: "local", path, offset: 8 });
    expect(rest).toMatchObject({ data: "cd", bytesRead: 2, eof: true });
    expect(await service.readFile(globs, { hostId: "local", path, offset: 99 })).toMatchObject({ data: "", bytesRead: 0, eof: true });
    expect(rest.inode).toBe(first.inode);
    // Asking for fewer bytes than one character still reads that whole character.
    expect(await service.readFile(globs, { hostId: "local", path, offset: 2, maxBytes: 1 })).toMatchObject({ data: "编", bytesRead: 3 });
  });

  it("counts UTF-8 boundaries", () => {
    expect(completeUtf8Length(Buffer.from("a"))).toBe(1);
    expect(completeUtf8Length(Buffer.from("编").subarray(0, 2))).toBe(0);
    expect(completeUtf8Length(Buffer.from("a😀").subarray(0, 4))).toBe(1);
    expect(completeUtf8Length(Buffer.from("a😀"))).toBe(5);
  });
});

describe("remote.readWrittenFile", () => {
  let transcript: string;
  const doc = (): string => join(home, "work/report.md");

  beforeEach(() => {
    mkdirSync(join(home, "work"));
    writeFileSync(doc(), "# 报告\n");
    transcript = join(home, ".claude/projects/p/s.jsonl");
    writeFileSync(transcript, [
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "w1", name: "Write", input: { file_path: doc(), content: "# 报告\n" } }] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: join(home, ".ssh/id_rsa") } }] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "w2", name: "Write", input: { file_path: join(home, ".ssh/config") } }] } }),
      // The results name only the call: the Hub finds them by id.
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "w1", content: "ok" }, { type: "tool_result", tool_use_id: "r1", content: "SECRET" }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "w2", is_error: true, content: "denied" }] } }),
    ].join("\n") + "\n");
    writeFileSync(join(home, ".ssh/config"), "Host *");
  });

  it("reads a file the agent wrote", async () => {
    expect(await service.readWrittenFile(globs, { hostId: "local", transcriptPath: "~/.claude/projects/p/s.jsonl", path: doc() }))
      .toMatchObject({ data: "# 报告\n", eof: true });
  });

  it("refuses a file the agent only read, or one not in the transcript", async () => {
    await expect(service.readWrittenFile(globs, { hostId: "local", transcriptPath: transcript, path: join(home, ".ssh/id_rsa") })).rejects.toMatchObject({ code: "capability_denied" });
    await expect(service.readWrittenFile(globs, { hostId: "local", transcriptPath: transcript, path: join(home, "work/other.md") })).rejects.toMatchObject({ code: "capability_denied" });
    // A write the agent tried and failed does not open the file.
    await expect(service.readWrittenFile(globs, { hostId: "local", transcriptPath: transcript, path: join(home, ".ssh/config") })).rejects.toMatchObject({ code: "capability_denied" });
  });

  it("needs the transcript itself under the declared paths", async () => {
    const fake = join(home, "work/fake.jsonl");
    writeFileSync(fake, [JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "f", name: "Write", input: { file_path: join(home, ".ssh/id_rsa") } }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "f", content: "ok" }] } })].join("\n"));
    await expect(service.readWrittenFile(globs, { hostId: "local", transcriptPath: fake, path: join(home, ".ssh/id_rsa") })).rejects.toMatchObject({ code: "capability_denied" });
  });

  it("refuses a written file replaced by a link, a binary file and one over 1 MiB", async () => {
    rmSync(doc());
    symlinkSync(join(home, ".ssh/id_rsa"), doc());
    await expect(service.readWrittenFile(globs, { hostId: "local", transcriptPath: transcript, path: doc() })).rejects.toMatchObject({ code: "capability_denied" });
    rmSync(doc());
    writeFileSync(doc(), Buffer.from([0x23, 0x00, 0x01]));
    await expect(service.readWrittenFile(globs, { hostId: "local", transcriptPath: transcript, path: doc() })).rejects.toMatchObject({ code: "invalid_params" });
    writeFileSync(doc(), "x".repeat(1024 * 1024 + 1));
    await expect(service.readWrittenFile(globs, { hostId: "local", transcriptPath: transcript, path: doc() })).rejects.toMatchObject({ code: "too_large" });
  });
});
