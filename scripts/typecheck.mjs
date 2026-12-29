import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const tsc = resolve(root, "node_modules/typescript/bin/tsc");
const noIncremental = process.argv.includes("--no-incremental") || process.env.ELO_TSC_NO_INCREMENTAL === "1";

mkdirSync(resolve(root, ".vite-cache/tsbuildinfo"), { recursive: true });

function check(project) {
  const args = [tsc, "--noEmit", "-p", project];
  if (noIncremental) args.push("--incremental", "false");

  const child = spawn(process.execPath, args, { cwd: root, stdio: "inherit" });
  child.on("error", (error) => {
    console.error(project, error);
    process.exitCode = 1;
  });
  child.on("exit", (code, signal) => {
    if (signal) console.error(`${project} terminated by ${signal}`);
    if (code !== 0) process.exitCode = 1;
  });
}

check("tsconfig.node.json");
check("tsconfig.web.json");
