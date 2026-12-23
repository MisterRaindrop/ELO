#!/usr/bin/env node
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkRemoteDaemonRelease } from "./daemon-build-inputs.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
try {
  const manifest = checkRemoteDaemonRelease(root);
  const engines = manifest.schema === 2 ? "Node and Rust" : "Node";
  process.stdout.write(`[remote-daemon] ${engines} release bundles match the current sources and package version.\n`);
} catch (error) {
  process.stderr.write(`[remote-daemon] ${error.message}\n`);
  process.exitCode = 1;
}
