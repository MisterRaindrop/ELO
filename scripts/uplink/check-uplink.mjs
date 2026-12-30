import { deepStrictEqual } from "node:assert";
import { readdirSync } from "node:fs";
import { checksums, createManifest, manifestName, outputDir, readOutput } from "./build-uplink.mjs";

export function checkUplink(dir = outputDir, readPackaged) {
  const json = readOutput(dir, manifestName);
  const manifest = JSON.parse(json);
  // Recompute from the fixed target list, never from paths supplied by the manifest.
  const expected = createManifest(dir);
  deepStrictEqual(manifest, expected, "Uplink manifest metadata or SHA-256 mismatch");
  if (readOutput(dir, "SHA256SUMS").toString() !== checksums(expected, json)) {
    throw new Error("Uplink SHA256SUMS mismatch");
  }
  const names = [manifestName, "SHA256SUMS", ...expected.artifacts.map(({ file }) => file)];
  deepStrictEqual(readdirSync(dir).sort(), names.sort(), "Unexpected files in Uplink output");
  if (readPackaged) {
    for (const name of names) {
      if (!readOutput(dir, name).equals(readPackaged(name))) {
        throw new Error(`Packaged Uplink file differs from the verified build: ${name}`);
      }
    }
  }
  return manifest;
}

if (import.meta.main) {
  const manifest = checkUplink();
  const targets = manifest.artifacts.map(({ platform, arch }) => `${platform}-${arch}`).join(", ");
  console.log(`Verified elo-uplink ${manifest.version} archives for ${targets} (protocol ${manifest.protocolVersion})`);
}
