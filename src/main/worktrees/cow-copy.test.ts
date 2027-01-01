import { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { copyIgnoredFile, setCowCopy } from "./cow-copy";

let root: string;
let source: string;
let destination: string;
const large = Buffer.alloc(1024 * 1024, 42);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "moshi-copy-"));
  source = join(root, "-source file");
  destination = join(root, "-destination file");
});

afterEach(() => {
  vi.unstubAllEnvs();
  setCowCopy(undefined);
  const names = readdirSync(root);
  rmSync(root, { recursive: true, force: true });
  expect(names.filter((name) => name.startsWith(".moshi-copy-"))).toEqual([]);
});

it("copies a small file", async () => {
  writeFileSync(source, "small");
  await copyIgnoredFile(source, destination);
  expect(readFileSync(destination, "utf8")).toBe("small");
});

it("keeps a large file's contents, mode and modification time", async () => {
  writeFileSync(source, large);
  chmodSync(source, 0o751);
  utimesSync(source, 1700000000, 1700000000);
  await copyIgnoredFile(source, destination);
  expect(readFileSync(destination).equals(large)).toBe(true);
  expect(lstatSync(destination).mode).toBe(lstatSync(source).mode);
  expect(lstatSync(destination).mtimeMs).toBe(lstatSync(source).mtimeMs);
});

it("copies a symbolic link as a link", async () => {
  writeFileSync(join(root, "target"), large);
  symlinkSync("target", source);
  await copyIgnoredFile(source, destination);
  expect(lstatSync(destination).isSymbolicLink()).toBe(true);
});

it("leaves an existing destination alone", async () => {
  writeFileSync(source, large);
  writeFileSync(destination, "mine");
  await copyIgnoredFile(source, destination);
  expect(readFileSync(destination, "utf8")).toBe("mine");
});

it("falls back when the clone cannot be put in place", async () => {
  writeFileSync(source, large);
  writeFileSync(join(root, "cp"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  vi.stubEnv("PATH", root);
  await copyIgnoredFile(source, destination);
  expect(readFileSync(destination).equals(large)).toBe(true);
});

it.each([true, false])("cleans up a partial copy and falls back (enabled %s)", async (enabled) => {
  writeFileSync(source, large);
  const tool = join(root, "cp");
  writeFileSync(tool, '#!/bin/sh\necho attempted > "$0.log"\necho partial > "$5"\nexit 1\n', { mode: 0o755 });
  vi.stubEnv("PATH", root);
  setCowCopy(() => enabled);
  await copyIgnoredFile(source, destination);
  expect(readdirSync(root).includes("cp.log")).toBe(enabled && ["darwin", "linux"].includes(process.platform));
  expect(readFileSync(destination).equals(large)).toBe(true);
});
