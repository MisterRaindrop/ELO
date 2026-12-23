// Builds the Wiki panel into plugins/knowledge/dist/wiki/: index.html and one bundled app.js with
// no external imports (the panel has no network). Usage: node plugins/knowledge/src/wiki/build.mjs [outDir]

import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(process.argv[2] ?? join(here, "../../dist/wiki"));

await mkdir(outDir, { recursive: true });
await build({
  entryPoints: [join(here, "app.ts")],
  outfile: join(outDir, "app.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  legalComments: "none",
  logLevel: "warning",
});
await writeFile(join(outDir, "index.html"), (await readFile(join(here, "index.html"), "utf8")).replace("./app.ts", "./app.js"));
console.log(`wiki panel built into ${outDir}`);
