import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readContainedFile } from "./safe-file";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "elo-safe-file-"));
  roots.push(root);
  await mkdir(join(root, "nested"));
  return root;
}

describe("safe-file", () => {
  it("reads a normal contained file", async () => {
    const root = await fixture();
    const path = join(root, "nested", "value.txt");
    await writeFile(path, "safe content");
    await expect(readContainedFile(root, path)).resolves.toEqual(Buffer.from("safe content"));
  });

  it.skipIf(process.platform === "win32")("rejects a symlink that escapes the containment root", async () => {
    const root = await fixture();
    const outside = join(root, "..", "elo-safe-file-outside.txt");
    await writeFile(outside, "outside");
    try {
      const link = join(root, "nested", "escape.txt");
      await symlink(outside, link);
      await expect(readContainedFile(root, link)).rejects.toThrow("containment root");
    } finally {
      await rm(outside, { force: true });
    }
  });

  it("rejects path traversal outside the root", async () => {
    const root = await fixture();
    const outside = join(root, "..", "elo-safe-file-traversal.txt");
    await writeFile(outside, "outside");
    try {
      await expect(readContainedFile(root, join(root, "nested", "..", "..", "elo-safe-file-traversal.txt")))
        .rejects.toThrow("containment root");
    } finally {
      await rm(outside, { force: true });
    }
  });

  it("enforces the byte cap while preserving the open-file read", async () => {
    const root = await fixture();
    const path = join(root, "nested", "large.txt");
    await writeFile(path, "0123456789");
    await expect(readContainedFile(root, path, { maxBytes: 10 })).resolves.toEqual(Buffer.from("0123456789"));
    await expect(readContainedFile(root, path, { maxBytes: 9, tooLarge: new Error("size cap") }))
      .rejects.toThrow("size cap");
    expect(await readFile(path, "utf8")).toBe("0123456789");
    expect((await lstat(path)).isFile()).toBe(true);
  });
});
