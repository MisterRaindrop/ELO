import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readLocalProject } from "./local-project-reader";
import { projectReaderScript } from "./project-reader";

let python = false;
try { execFileSync("python3", ["-c", "pass"], { stdio: "ignore" }); python = true; } catch { /* No Python: the parity cases skip. */ }

let directory = "";
let root = "";

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "moshi-local-reader-"));
  root = join(directory, "project");
  await mkdir(join(root, "src", "deep"), { recursive: true });
  await mkdir(join(root, "node_modules", "x"), { recursive: true });
  await mkdir(join(root, "B"));
  await writeFile(join(root, "README.md"), "# Title\r\nHello World\rsecond\u2028third\n\nlast");
  await writeFile(join(root, "src", "main.ts"), "﻿export const hello = 'world';\nconst HELLO = 2;\n");
  await writeFile(join(root, "src", "deep", "emoji.ts"), `// ${"😀".repeat(400)} hello\n`);
  await writeFile(join(root, "src", "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  await writeFile(join(root, "src", "binary.bin"), Buffer.from([1, 0, 2]));
  await writeFile(join(root, "B", "a.txt"), "hello from B");
  await writeFile(join(root, "a.txt"), "hello from root");
  await writeFile(join(root, ".env"), "SECRET=1");
  await writeFile(join(root, "id_rsa"), "key");
  await writeFile(join(root, "node_modules", "x", "index.js"), "hello");
  await writeFile(join(directory, "outside.txt"), "hello outside");
  await symlink(join(directory, "outside.txt"), join(root, "link.txt"));
  await symlink(join(root, "src"), join(root, "srclink"));
  await writeFile(join(root, "long.txt"), Array.from({ length: 300 }, (_, i) => `line ${i} ${"x".repeat(80)}`).join("\n"));
});
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

function viaPython(request: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(execFileSync("python3", ["-c", projectReaderScript], { input: JSON.stringify(request), encoding: "utf8" })) as Record<string, unknown>;
}

describe("local project reader", () => {
  it.skipIf(!python)("returns what the Python reader returns, operation by operation", async () => {
    const requests: Record<string, unknown>[] = [
      { operation: "inspect" },
      { operation: "list_files", path: "" },
      { operation: "list_files", path: "src" },
      { operation: "search_text", path: "", query: "HELLO" },
      { operation: "search_text", path: "", query: "😀 hello" },
      { operation: "read_file", path: "README.md" },
      { operation: "read_file", path: "src/main.ts", start: 2, count: 1 },
      { operation: "read_file", path: "src/deep/emoji.ts" },
      { operation: "read_file", path: "long.txt", start: "3", count: 200 },
      { operation: "read_file", path: "long.txt", start: 0, count: 0 },
    ];
    for (const request of requests) {
      expect(await readLocalProject({ ...request, root }), JSON.stringify(request)).toEqual(viaPython({ ...request, root }));
    }
  });

  it.skipIf(!python)("refuses what the Python reader refuses", async () => {
    const refused: Record<string, unknown>[] = [
      { operation: "read_file", path: "../outside.txt" },
      { operation: "read_file", path: "/etc/passwd" },
      { operation: "read_file", path: ".env" },
      { operation: "read_file", path: "id_rsa" },
      { operation: "read_file", path: "link.txt" },
      { operation: "read_file", path: "srclink/main.ts" },
      { operation: "read_file", path: "src/latin1.txt" },
      { operation: "read_file", path: "src/binary.bin" },
      { operation: "read_file", path: "missing.txt" },
      { operation: "list_files", path: "node_modules" },
      { operation: "search_text", path: "", query: "" },
      { operation: "unknown" },
    ];
    for (const request of refused) {
      const expected = viaPython({ ...request, root });
      const local = await readLocalProject({ ...request, root });
      expect(typeof expected.error, JSON.stringify(request)).toBe("string");
      expect(typeof local.error, JSON.stringify(request)).toBe("string");
      // OS errors are worded by each runtime; the reader's own refusals match word for word.
      if (!String(expected.error).startsWith("[Errno")) expect(local.error).toBe(expected.error);
    }
    for (const bad of ["/", join(directory, "nope")]) {
      expect(await readLocalProject({ operation: "inspect", root: bad })).toEqual(viaPython({ operation: "inspect", root: bad }));
    }
  });

  it("lists, reads and searches without Python", async () => {
    const listed = await readLocalProject({ operation: "list_files", path: "", root });
    expect(listed).toMatchObject({ truncated: false });
    expect(listed.entries).toEqual(expect.arrayContaining(["a.txt", "B/a.txt", "src/main.ts", "src/deep/emoji.ts"]));
    expect(listed.entries).not.toEqual(expect.arrayContaining([".env", "link.txt", "node_modules/x/index.js"]));
    expect(await readLocalProject({ operation: "read_file", path: "src/main.ts", start: 1, count: 1, root }))
      .toMatchObject({ text: "1: ﻿export const hello = 'world';", totalLines: 2 });
  });
});
