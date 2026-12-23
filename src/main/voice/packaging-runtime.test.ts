import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { runsOnAppleSilicon, linksOnlySystemLibraries } = require("../../../scripts/macho.cjs") as {
  runsOnAppleSilicon(path: string): boolean;
  linksOnlySystemLibraries(output: string): boolean;
};

let directory = "";
beforeAll(async () => { directory = await mkdtemp(join(tmpdir(), "moshi-macho-")); });
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

function thin(cpu: number): Buffer {
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(cpu, 4);
  return header;
}

function universal(cpus: number[]): Buffer {
  const header = Buffer.alloc(8 + cpus.length * 20);
  header.writeUInt32BE(0xcafebabe, 0);
  header.writeUInt32BE(cpus.length, 4);
  cpus.forEach((cpu, index) => header.writeUInt32BE(cpu, 8 + index * 20));
  return header;
}

describe("bundled binaries for a fresh Mac", () => {
  it("accepts an arm64 Mach-O, thin or universal, and refuses a shim or an Intel-only build", async () => {
    const cases: [string, Buffer, boolean][] = [
      ["arm64", thin(0x0100000c), true],
      ["x86_64", thin(0x01000007), false],
      ["universal", universal([0x01000007, 0x0100000c]), true],
      ["universal-intel", universal([0x01000007]), false],
      ["shim", Buffer.from("#!/usr/bin/env bash\nexec mise x -- uv \"$@\"\n"), false],
      ["empty", Buffer.alloc(0), false],
    ];
    for (const [name, content, expected] of cases) {
      await writeFile(join(directory, name), content);
      expect(runsOnAppleSilicon(join(directory, name)), name).toBe(expected);
    }
  });

  it("allows only libraries every Mac has", () => {
    expect(linksOnlySystemLibraries("/x/livekit-server:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)\n\t/System/Library/Frameworks/Security.framework/Versions/A/Security (x)\n")).toBe(true);
    expect(linksOnlySystemLibraries("/x/uv:\n\t/opt/homebrew/opt/openssl@3/lib/libssl.3.dylib (x)\n\t/usr/lib/libSystem.B.dylib (x)\n")).toBe(false);
  });
});
