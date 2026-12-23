const { readFileSync } = require("node:fs");

const CPU_ARM64 = 0x0100000c;

/**
 * Whether a file is a Mach-O executable that runs on Apple Silicon: a thin arm64 binary or a
 * universal one with an arm64 slice. A version-manager shim (a shell or Python script) is not.
 */
function runsOnAppleSilicon(path) {
  const header = readFileSync(path).subarray(0, 4096);
  if (header.length < 8) return false;
  // Thin 64-bit Mach-O, little-endian: magic 0xfeedfacf, then the CPU type.
  if (header.readUInt32LE(0) === 0xfeedfacf) return header.readUInt32LE(4) === CPU_ARM64;
  // Universal binary, big-endian: magic 0xcafebabe, slice count, then 20-byte slice records.
  if (header.readUInt32BE(0) === 0xcafebabe) {
    const count = header.readUInt32BE(4);
    if (count < 1 || count > 16) return false;
    for (let index = 0; index < count; index += 1) {
      const offset = 8 + index * 20;
      if (offset + 4 <= header.length && header.readUInt32BE(offset) === CPU_ARM64) return true;
    }
  }
  return false;
}

/** `otool -L` output: true when every linked library ships with macOS. */
function linksOnlySystemLibraries(otoolOutput) {
  return otoolOutput.split("\n").slice(1).map((line) => line.trim().split(" ")[0]).filter(Boolean)
    .every((library) => library.startsWith("/usr/lib/") || library.startsWith("/System/Library/"));
}

module.exports = { runsOnAppleSilicon, linksOnlySystemLibraries };
