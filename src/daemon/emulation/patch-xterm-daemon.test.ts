// scripts/patch-xterm-daemon.cjs run on a copy of the installed serializer in a private root.
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repo = resolve(".");
const patchName = "@xterm__addon-serialize@0.15.0-beta.330.patch";
const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

describe("patch-xterm-daemon.cjs", () => {
  let root: string;
  let lib: string;
  const run = () => spawnSync(process.execPath, [join(root, "scripts", "patch-xterm-daemon.cjs")], { encoding: "utf8" });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "zxp-"));
    for (const part of ["scripts/patch-xterm-daemon.cjs", `patches/${patchName}`, "node_modules/@xterm/addon-serialize-daemon"]) {
      cpSync(join(repo, part), join(root, part), { recursive: true });
    }
    lib = join(root, "node_modules/@xterm/addon-serialize-daemon/lib");
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("accepts the installed, patched library as it is", () => {
    const before = { js: hash(join(lib, "addon-serialize.js")), mjs: hash(join(lib, "addon-serialize.mjs")) };
    expect(run().status).toBe(0);
    expect({ js: hash(join(lib, "addon-serialize.js")), mjs: hash(join(lib, "addon-serialize.mjs")) }).toEqual(before);
  });

  it("fails loudly when the bundle's lib/addon-serialize.js is neither published nor patched", () => {
    appendFileSync(join(lib, "addon-serialize.js"), "\n// changed\n");
    const result = run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("addon-serialize.js");
  });

  it("fails loudly when lib/addon-serialize.mjs alone was changed", () => {
    appendFileSync(join(lib, "addon-serialize.mjs"), "\n// changed\n");
    expect(run().status).not.toBe(0);
  });
});
