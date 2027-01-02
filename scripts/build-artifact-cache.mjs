import { createHash } from "node:crypto";
import {
  copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function describe(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || !stat.size) throw new Error("Expected a nonempty regular archive");
  return { size: stat.size, sha256: digest(readFileSync(file)) };
}

// Both the cache path and the output filenames come from the builder, never from cached JSON.
// Publish the checksums last. A concurrent or interrupted replacement can only cause a miss.
export function artifactCache(root, inputs) {
  const key = digest(JSON.stringify(inputs));
  const dir = join(root, "artifacts-v1", key);
  const archive = (index) => `${index}.tar.gz`;
  return {
    restore(stage, files, verify) {
      const copied = [];
      try {
        if (!lstatSync(dir).isDirectory()) return;
        const index = join(dir, "index.json");
        if (!lstatSync(index).isFile()) return;
        const { archives, metadata, checksum } = JSON.parse(readFileSync(index, "utf8"));
        if (archives.length !== files.length || checksum !== digest(JSON.stringify([key, archives, metadata]))) return;
        for (const [i, file] of files.entries()) {
          const from = join(dir, archive(i));
          const to = join(stage, file);
          const stat = lstatSync(from);
          if (!stat.isFile() || stat.size !== archives[i].size) throw new Error("Invalid cached archive");
          copied.push(to);
          copyFileSync(from, to);
          if (describe(to).sha256 !== archives[i].sha256) throw new Error("Archive SHA-256 mismatch");
        }
        return verify(metadata, archives);
      } catch (error) {
        for (const file of copied) rmSync(file, { force: true });
        if (error.code !== "ENOENT") console.warn(`Ignoring invalid build cache: ${error.message}`);
      }
    },
    save(stage, files, metadata = {}) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!lstatSync(dir).isDirectory()) throw new Error("Expected a regular build cache directory");
      const temp = mkdtempSync(join(dir, ".write-"));
      try {
        const archives = files.map((file, i) => {
          const entry = archive(i);
          copyFileSync(join(stage, file), join(temp, entry));
          const info = describe(join(temp, entry));
          renameSync(join(temp, entry), join(dir, entry));
          return info;
        });
        const checksum = digest(JSON.stringify([key, archives, metadata]));
        writeFileSync(join(temp, "index.json"), JSON.stringify({ archives, metadata, checksum }));
        renameSync(join(temp, "index.json"), join(dir, "index.json"));
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    },
  };
}
