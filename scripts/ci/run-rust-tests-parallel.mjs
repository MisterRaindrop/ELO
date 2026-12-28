import { spawn } from "node:child_process";
import os from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SLOW_TARGET_PRIORITY = new Map([
  ["daemon_v1", 100],
  ["cli", 95],
  ["domains", 90],
  ["e2e_serve_integration", 85],
  ["uplink_tier_t", 80],
  ["uplink_tier_f_a", 75],
  ["sandbox", 70],
  ["standalone", 65],
  ["security_redlines", 60],
  ["agent_hub", 55],
]);

export function detectCpuCount() {
  return typeof os.availableParallelism === "function"
    ? os.availableParallelism()
    : Math.max(1, os.cpus().length);
}

export function parseArgs(argv, cpuCount = detectCpuCount()) {
  let jobs;
  let testThreads;
  const cargoArgs = [];
  let passthrough = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (passthrough) {
      cargoArgs.push(arg);
      continue;
    }
    if (arg === "--") {
      passthrough = true;
      continue;
    }
    if (arg === "--jobs" || arg === "-j") {
      jobs = Number(argv[++i]);
      if (!Number.isInteger(jobs) || jobs < 1) {
        throw new Error("Expected a positive integer after --jobs");
      }
    } else if (arg.startsWith("--jobs=")) {
      jobs = Number(arg.slice("--jobs=".length));
      if (!Number.isInteger(jobs) || jobs < 1) {
        throw new Error(`Invalid --jobs value: ${arg}`);
      }
    } else if (arg === "--test-threads") {
      testThreads = Number(argv[++i]);
      if (!Number.isInteger(testThreads) || testThreads < 1) {
        throw new Error("Expected a positive integer after --test-threads");
      }
    } else if (arg.startsWith("--test-threads=")) {
      testThreads = Number(arg.slice("--test-threads=".length));
      if (!Number.isInteger(testThreads) || testThreads < 1) {
        throw new Error(`Invalid --test-threads value: ${arg}`);
      }
    } else {
      cargoArgs.push(arg);
    }
  }

  const resolvedJobs = jobs ?? Math.max(2, Math.min(4, cpuCount));
  const resolvedTestThreads = testThreads ?? 4;

  return { jobs: resolvedJobs, testThreads: resolvedTestThreads, cargoArgs };
}

function packageNameFromId(packageId, manifestPath) {
  if (typeof packageId === "string") {
    const hashIdx = packageId.lastIndexOf("#");
    if (hashIdx !== -1) {
      const tail = packageId.slice(hashIdx + 1);
      if (tail.includes("@")) {
        const name = tail.split("@")[0];
        if (name) return name;
      }
      const beforeHash = packageId.slice(0, hashIdx);
      const slashIdx = beforeHash.lastIndexOf("/");
      if (slashIdx !== -1) {
        const dirName = beforeHash.slice(slashIdx + 1);
        if (dirName) return dirName;
      }
    }
    const firstSpace = packageId.indexOf(" ");
    if (firstSpace > 0) return packageId.slice(0, firstSpace);
  }
  return dirname(manifestPath).split(/[\\/]/u).pop() || "crate";
}

export function extractTestExecutables(jsonLines) {
  const seen = new Set();
  const items = [];
  for (const rawLine of jsonLines.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      msg.reason !== "compiler-artifact" ||
      msg.profile?.test !== true ||
      typeof msg.executable !== "string" ||
      !msg.executable
    ) {
      continue;
    }
    if (seen.has(msg.executable)) continue;
    seen.add(msg.executable);
    const targetName = msg.target?.name ?? "test";
    const manifestPath = msg.manifest_path ?? "";
    const pkgName = packageNameFromId(msg.package_id, manifestPath);
    const kinds = Array.isArray(msg.target?.kind) ? msg.target.kind : [];
    const isIntegration = kinds.includes("test");
    items.push({
      executable: msg.executable,
      targetName,
      pkgName,
      label: `${pkgName}::${targetName}`,
      manifestDir: manifestPath ? dirname(manifestPath) : process.cwd(),
      isIntegration,
    });
  }
  return orderExecutables(items);
}

export function orderExecutables(items) {
  return [...items].sort((a, b) => {
    const prioDiff =
      (SLOW_TARGET_PRIORITY.get(b.targetName) ?? 0) -
      (SLOW_TARGET_PRIORITY.get(a.targetName) ?? 0);
    if (prioDiff !== 0) return prioDiff;
    if (a.isIntegration !== b.isIntegration) return a.isIntegration ? -1 : 1;
    return a.label.localeCompare(b.label);
  });
}

function summarizeTestResult(output) {
  const matches = [...output.matchAll(/^test result: .*$/gmu)];
  if (matches.length === 0) return { line: "", passed: 0 };
  const line = matches[matches.length - 1][0];
  const passedMatch = /(\d+) passed/u.exec(line);
  return { line, passed: passedMatch ? Number(passedMatch[1]) : 0 };
}

function runCommandCapture(command, args, options) {
  return new Promise((resolvePromise) => {
    const startedAt = Date.now();
    const child = spawn(command, args, options);
    const chunks = [];
    child.stdout?.on("data", (chunk) => chunks.push(chunk));
    child.stderr?.on("data", (chunk) => chunks.push(chunk));
    child.on("error", (err) => {
      resolvePromise({
        code: 1,
        signal: null,
        output: Buffer.concat(chunks).toString("utf8") + `\n${err.message}\n`,
        durationMs: Date.now() - startedAt,
      });
    });
    child.on("close", (code, signal) => {
      resolvePromise({
        code: code ?? (signal ? 1 : 0),
        signal,
        output: Buffer.concat(chunks).toString("utf8"),
        durationMs: Date.now() - startedAt,
      });
    });
  });
}

export async function runExecutablesInParallel(items, { jobs, testThreads, env = process.env, runner }) {
  if (items.length === 0) {
    throw new Error("No compiled Rust test executables were discovered");
  }
  const execOne =
    runner ??
    ((item) => {
      const args = ["--test-threads", String(testThreads)];
      if (env.CARGO_TERM_COLOR === "always" || process.stdout.isTTY) {
        args.push("--color=always");
      }
      return runCommandCapture(item.executable, args, {
        cwd: item.manifestDir,
        env: { ...env, CARGO_MANIFEST_DIR: item.manifestDir },
        stdio: ["ignore", "pipe", "pipe"],
      });
    });

  let nextIndex = 0;
  let completed = 0;
  let totalPassed = 0;
  const failures = [];
  const total = items.length;
  const workerCount = Math.min(jobs, total);

  async function worker() {
    while (true) {
      const index = nextIndex;
      if (index >= total) return;
      nextIndex += 1;
      const item = items[index];
      const result = await execOne(item);
      completed += 1;
      const secs = (result.durationMs / 1000).toFixed(2);
      const { line, passed } = summarizeTestResult(result.output);
      totalPassed += passed;
      const prefix = `[${String(completed).padStart(String(total).length, " ")}/${total}]`;
      if (result.code === 0) {
        console.log(`✓ ${prefix} ${item.label} (${secs}s)${line ? ` — ${line}` : ""}`);
      } else {
        console.error(
          `✗ ${prefix} ${item.label} (${secs}s, exit ${result.code}${result.signal ? `, signal ${result.signal}` : ""})`,
        );
        if (result.output.trim()) console.error(result.output.trimEnd());
        failures.push({ item, result });
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return { total, totalPassed, failures };
}

async function compileTests(cargoArgs) {
  const startedAt = Date.now();
  const fullArgs = [
    "test",
    "--locked",
    "--no-run",
    "--message-format=json-render-diagnostics",
    ...cargoArgs,
  ];
  console.log(`$ cargo ${fullArgs.join(" ")}`);
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("cargo", fullArgs, {
      stdio: ["ignore", "pipe", "inherit"],
    });
    const stdoutChunks = [];
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.on("error", rejectPromise);
    child.on("close", (code, signal) => {
      resolvePromise({
        code: code ?? (signal ? 1 : 0),
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        durationMs: Date.now() - startedAt,
      });
    });
  });
}

async function main() {
  const { jobs, testThreads, cargoArgs } = parseArgs(process.argv.slice(2));
  const compile = await compileTests(cargoArgs);
  if (compile.code !== 0) {
    process.exitCode = compile.code;
    return;
  }
  const executables = extractTestExecutables(compile.stdout);
  console.log(
    `Compiled ${executables.length} test binaries in ${(compile.durationMs / 1000).toFixed(1)}s; running with jobs=${jobs}, test-threads=${testThreads}`,
  );
  const testStart = Date.now();
  const { total, totalPassed, failures } = await runExecutablesInParallel(executables, {
    jobs,
    testThreads,
  });
  const testSecs = ((Date.now() - testStart) / 1000).toFixed(1);
  console.log(
    `Finished ${total} Rust test binaries (${totalPassed} tests passed, ${failures.length} binaries failed) in ${testSecs}s`,
  );
  if (failures.length > 0) {
    console.error("Failed Rust test binaries:");
    for (const { item } of failures) console.error(`  - ${item.label}`);
    process.exitCode = 1;
  }
}

const isEntry =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntry) {
  main().catch((err) => {
    console.error(`[run-rust-tests-parallel] ${err.message}`);
    process.exitCode = 1;
  });
}
