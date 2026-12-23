import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectReader } from "./project-reader";
import type { HostRecord } from "../../shared/contracts";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

async function fixture(): Promise<{ root: string; outside: string; reader: ProjectReader }> {
  const directory = await mkdtemp(join(tmpdir(), "moshi-voice-reader-"));
  directories.push(directory);
  const root = join(directory, "project with ' quotes");
  await mkdir(root);
  await writeFile(join(root, "main.ts"), "// greeting\nexport const hello = 'world';\n");
  await writeFile(join(root, ".env.local"), "API_KEY=never-read-this");
  await writeFile(join(root, "key.pem"), "private");
  await mkdir(join(root, ".ssh"));
  await writeFile(join(root, ".ssh", "config"), "private config");
  const outside = join(directory, "outside.txt");
  await writeFile(outside, "outside-secret");
  await symlink(outside, join(root, "shortcut.ts"));
  const reader = new ProjectReader({ run: vi.fn() });
  return { root, outside, reader };
}

describe("voice project scope", () => {
  it("reads bounded numbered lines and searches literal code", async () => {
    const { root, reader } = await fixture();
    expect(await reader.run(root, undefined, "read_file", { path: "main.ts", start: 2, count: 1 })).toMatchObject({ text: "2: export const hello = 'world';", totalLines: 2 });
    expect(await reader.run(root, undefined, "search_text", { path: "", query: "HELLO" })).toMatchObject({ entries: [{ path: "main.ts", line: 2, text: "export const hello = 'world';" }] });
  });
  it("does not enumerate credentials or follow links", async () => {
    const { root, reader } = await fixture();
    expect(await reader.run(root, undefined, "list_files", { path: "" })).toMatchObject({ entries: ["main.ts"] });
    for (const path of ["../outside.txt", "/etc/passwd", ".env.local", "key.pem", ".ssh/config", "shortcut.ts"]) {
      await expect(reader.run(root, undefined, "read_file", { path })).rejects.toThrow();
    }
  });
  it("rejects binary and oversized content and redacts tokens without corrupting JSON", async () => {
    const { root, reader } = await fixture();
    await writeFile(join(root, "binary"), Buffer.from([1, 0, 2]));
    await writeFile(join(root, "large.ts"), "x".repeat(196_609));
    await writeFile(join(root, "config.ts"), "API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456\nconst ok = true;");
    await expect(reader.run(root, undefined, "read_file", { path: "binary" })).rejects.toThrow("binary");
    await expect(reader.run(root, undefined, "read_file", { path: "large.ts" })).rejects.toThrow("192");
    const value = await reader.run(root, undefined, "read_file", { path: "config.ts" });
    expect(value.text).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(value.text).toContain("const ok = true");
  });
  it("honors cancellation before starting any remote read", async () => {
    const run = vi.fn();
    const reader = new ProjectReader({ run });
    const controller = new AbortController(); controller.abort();
    await expect(reader.run("/project", undefined, "list_files", {}, controller.signal)).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });
  it("returns a remote command's nonzero exit status and output", async () => {
    const run = vi.fn(async (_host: HostRecord, argv: readonly string[]) => ({
      stdout: `test failed\n${argv.at(-1)}2\n`, stderr: "missing fixture", exitCode: 0,
    }));
    const reader = new ProjectReader({ run });
    const host = { id: "remote", address: "example.test" } as HostRecord;
    await expect(reader.runCommand("/project", host, "npm test")).resolves.toMatchObject({
      exitCode: 2, stdout: "test failed", stderr: "missing fixture",
    });
    expect(run.mock.calls[0][1]).toContain("npm test");
    expect(run.mock.calls[0][1]).toContain("/project");
  });
});
