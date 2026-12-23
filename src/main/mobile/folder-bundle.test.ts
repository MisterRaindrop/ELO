import { mkdtemp, mkdir, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FOLDER_BYTES, packFolder, unpackFolder, validateFolderManifest } from "./folder-bundle";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "moshi-folder-test-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
function bundle(entries: unknown[], payload = Buffer.alloc(0)): Buffer {
  const manifest = Buffer.from(JSON.stringify({ version: 1, entries }));
  const header = Buffer.alloc(12); header.write("MOSHIF01"); header.writeUInt32BE(manifest.length, 8);
  return Buffer.concat([header, manifest, payload]);
}
it("round trips hidden, Unicode, binary and empty entries without merging existing directories", async () => {
  const source = join(root, "source"); await mkdir(join(source, "中文", "空目录"), { recursive: true });
  const bytes = Buffer.from(Array.from({ length: 4096 }, (_, index) => index % 256));
  await writeFile(join(source, "中文", "binary.bin"), bytes); await writeFile(join(source, ".hidden"), "hidden");
  const archive = join(root, "folder.bundle"); await packFolder(source, archive);
  const target = join(root, "target"); await unpackFolder(archive, target);
  expect(await readFile(join(target, "中文", "binary.bin"))).toEqual(bytes);
  expect((await stat(join(target, "中文", "空目录"))).isDirectory()).toBe(true);
  expect(await readFile(join(target, ".hidden"), "utf8")).toBe("hidden");
  await expect(unpackFolder(archive, target)).rejects.toThrow();
});
it("rejects traversal, collisions, missing parents, links, invalid sizes and excessive depth before extraction", async () => {
  const file = (path: string, size = 0) => ({ path, size, kind: "file" });
  const invalid: unknown[][] = [
    [file("../outside")], [file("/absolute")], [file("a\\b")], [file("a/../b")], [file("a//b")], [file("a\0b")],
    [file("same"), file("SAME")], [file("é"), file("e\u0301")], [file("missing/child")],
    [{ path: "link", kind: "link", size: 0 }], [file("a", -1)], [file("a", 0.5)],
    [file("a", FOLDER_BYTES), file("b", 1)], [{ path: "dir", kind: "directory", size: 1 }],
    [file("x/".repeat(32) + "deep")], Array.from({ length: 1001 }, (_, i) => file(`f${i}`)),
  ];
  for (const entries of invalid) {
    const archive = join(root, "invalid.bundle"); await writeFile(archive, bundle(entries));
    await expect(unpackFolder(archive, join(root, "target"))).rejects.toThrow();
    await expect(stat(join(root, "target"))).rejects.toMatchObject({ code: "ENOENT" });
  }
  expect(() => validateFolderManifest({ version: 2, entries: [] })).toThrow();
});
it("rejects truncated, trailing or oversized headers and refuses local links or huge sparse files", async () => {
  const valid = bundle([{ path: "a", kind: "file", size: 2 }], Buffer.from([0, 255]));
  const largeHeader = Buffer.from(valid); largeHeader.writeUInt32BE(999_999, 8);
  for (const bytes of [valid.subarray(0, 5), valid.subarray(0, -1), Buffer.concat([valid, Buffer.from([1])]), largeHeader]) {
    const archive = join(root, "invalid"); await writeFile(archive, bytes);
    await expect(unpackFolder(archive, join(root, "target"))).rejects.toThrow();
    await expect(stat(join(root, "target"))).rejects.toMatchObject({ code: "ENOENT" });
  }
  const source = join(root, "source"); await mkdir(source);
  await symlink(root, join(source, "link")); await expect(packFolder(source, join(root, "bundle"))).rejects.toThrow("符号链接");
  await rm(join(source, "link")); await writeFile(join(source, "huge"), ""); await truncate(join(source, "huge"), FOLDER_BYTES + 1);
  await expect(packFolder(source, join(root, "bundle"))).rejects.toThrow("限制");
});
