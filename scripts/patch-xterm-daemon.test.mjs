import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { patchAddonSerialize } from "./patch-xterm-daemon.cjs";

const fixtures = [
  {
    file: "lib/addon-serialize.js",
    before: "header\nold\nunchanged\nfooter\n",
    after: "header\nnew\nmore\nunchanged\nupdated footer\n",
    hunks: ["@@ -1,2 +1,3 @@", " header", "-old", "+new", "+more", "@@ -4 +5 @@", "-footer", "+updated footer"],
  },
  {
    file: "lib/addon-serialize.js.map",
    before: '{"version":3}',
    after: '{"version":3,"sources":[]}',
    hunks: [
      "@@ -1 +1 @@",
      '-{"version":3}',
      "\\ No newline at end of file",
      '+{"version":3,"sources":[]}',
      "\\ No newline at end of file",
    ],
  },
];

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

const files = fixtures.map(({ file, before, after }) => ({
  file,
  published: sha256(before),
  patched: sha256(after),
}));
const patch = fixtures.flatMap(({ file, hunks }) => [
  `diff --git a/${file} b/${file}`,
  "index 0000000..1111111 100644",
  `--- a/${file}`,
  `+++ b/${file}`,
  ...hunks,
]).join("\n") + "\n";

let root;
let installation;
let patchFile;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "elo-xterm-patch-"));
  installation = join(root, "addon-serialize-daemon");
  mkdirSync(join(installation, "lib"), { recursive: true });
  writeFileSync(join(installation, "package.json"), JSON.stringify({ version: "0.15.0-beta.330" }));
  for (const { file, before } of fixtures) writeFileSync(join(installation, file), before);
  patchFile = join(root, "serialize.patch");
  writeFileSync(patchFile, patch);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("daemon serializer postinstall patch", () => {
  it("applies multiple hunks and preserves the missing final newline with a CRLF patch", () => {
    writeFileSync(patchFile, patch.replaceAll("\n", "\r\n"));
    expect(patchAddonSerialize(installation, { patchFile, files })).toBe("patched");
    for (const { file, after } of fixtures) {
      expect(readFileSync(join(installation, file), "utf8")).toBe(after);
    }
  });

  it("recognizes already-patched files without rewriting them", () => {
    expect(patchAddonSerialize(installation, { patchFile, files })).toBe("patched");
    const path = join(installation, fixtures[0].file);
    utimesSync(path, new Date(0), new Date(0));
    const originalMtime = statSync(path).mtimeMs;
    expect(patchAddonSerialize(installation, { patchFile, files })).toBe("already patched");
    expect(statSync(path).mtimeMs).toBe(originalMtime);
  });

  it("reports an unexpected file hash before modifying any files", () => {
    writeFileSync(join(installation, fixtures[1].file), "unexpected content");
    expect(() => patchAddonSerialize(installation, { patchFile, files }))
      .toThrow(/lib\/addon-serialize\.js\.map: unexpected SHA-256/);
    expect(readFileSync(join(installation, fixtures[0].file), "utf8")).toBe(fixtures[0].before);
  });

  it("reports a mismatched patch anchor before modifying any files", () => {
    writeFileSync(patchFile, patch.replace('-{"version":3}', '-{"version":4}'));
    expect(() => patchAddonSerialize(installation, { patchFile, files }))
      .toThrow(/lib\/addon-serialize\.js\.map: patch context does not match at line 1/);
    expect(readFileSync(join(installation, fixtures[0].file), "utf8")).toBe(fixtures[0].before);
  });

  it("can finish an interrupted install with a mix of known file versions", () => {
    const path = join(installation, fixtures[0].file);
    writeFileSync(path, fixtures[0].after);
    expect(patchAddonSerialize(installation, { patchFile, files })).toBe("patched");
    expect(readFileSync(join(installation, fixtures[1].file), "utf8")).toBe(fixtures[1].after);
    expect(patchAddonSerialize(installation, { patchFile, files })).toBe("already patched");
  });
});
