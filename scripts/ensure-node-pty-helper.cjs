if (process.platform !== "darwin") process.exit(0);

const { chmodSync, existsSync, readdirSync } = require("node:fs");
const { join } = require("node:path");

const prebuildsPath = join(
  __dirname,
  "..",
  "node_modules",
  "node-pty",
  "prebuilds",
);

if (!existsSync(prebuildsPath)) {
  throw new Error(`node-pty prebuilds are missing: ${prebuildsPath}`);
}

let helperCount = 0;
for (const entry of readdirSync(prebuildsPath, { withFileTypes: true })) {
  if (!entry.isDirectory() || !entry.name.startsWith("darwin-")) continue;

  const helperPath = join(prebuildsPath, entry.name, "spawn-helper");
  if (!existsSync(helperPath)) continue;

  chmodSync(helperPath, 0o755);
  helperCount += 1;
}

if (helperCount === 0) {
  throw new Error(`node-pty spawn-helper is missing: ${prebuildsPath}`);
}

console.log(`Prepared ${helperCount} node-pty spawn helper(s) for macOS development.`);
