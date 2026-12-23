import { execFile, spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { DEFAULT_VERIFICATION_TIMEOUT_SECONDS } from "../../shared/project-contract";
import { loadProjectContract } from "./ProjectContractLoader";

type CheckResult = { command: string; exitCode: number; output: string };

const MAX_OUTPUT = 120_000;

async function killCommandTree(child: ChildProcess): Promise<void> {
  if (!child.pid) return;
  if (process.platform === "win32") {
    const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    await new Promise<void>((done) => {
      execFile(taskkill, ["/pid", String(child.pid), "/t", "/f"], { timeout: 2_000, windowsHide: true }, () => {
        child.kill("SIGKILL");
        done();
      });
    });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
}

function runCommand(
  command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, signal: AbortSignal,
): Promise<CheckResult> {
  if (signal.aborted) return Promise.resolve({ command, exitCode: 130, output: "Verification interrupted." });
  return new Promise((resolve, reject) => {
    const child = spawn(command, [], {
      cwd, env, shell: true, detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    let output = "";
    let terminating = false;
    const append = (chunk: string) => { output = (output + chunk).slice(-MAX_OUTPUT); };
    child.stdout.setEncoding("utf8").on("data", append);
    child.stderr.setEncoding("utf8").on("data", append);

    function cleanUp() {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
    function terminate(exitCode: number, message: string) {
      terminating = true;
      cleanUp();
      void killCommandTree(child).then(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        append(`\n${message}`);
        resolve({ command, exitCode, output: output.trim() });
      }, reject);
    }
    function abort() {
      terminate(130, "Verification interrupted.");
    }
    const timer = setTimeout(() => terminate(124, "Verification timed out."), timeoutMs);
    signal.addEventListener("abort", abort, { once: true });
    child.on("error", (error) => {
      cleanUp();
      if (!terminating) reject(error);
    });
    child.on("close", (exitCode) => {
      cleanUp();
      if (!terminating) resolve({ command, exitCode: exitCode ?? 1, output: output.trim() });
    });
  });
}

export async function runHeadlessVerification(filePath: string, env: NodeJS.ProcessEnv) {
  const contract = await loadProjectContract(filePath);
  const { sandbox, verify } = contract;
  if ((sandbox?.mode && sandbox.mode !== "off") || (sandbox?.network && sandbox.network !== "full")
    || sandbox?.additionalReadPaths?.length || sandbox?.additionalWritePaths?.length) {
    throw new Error("Headless verification cannot enforce the sandbox policy in elo.yaml. Use an execution environment that supports the configured policy.");
  }
  if (!verify?.commands?.length) throw new Error("Add at least one command to verify.commands in elo.yaml.");
  const timeoutMs = (verify.timeoutSeconds ?? DEFAULT_VERIFICATION_TIMEOUT_SECONDS) * 1000;
  const checks: CheckResult[] = [];
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    for (const command of verify.commands) {
      const check = await runCommand(command, dirname(filePath), env, timeoutMs, controller.signal);
      checks.push(check);
      if (check.exitCode !== 0) return { passed: false, exitCode: check.exitCode, checks };
    }
    return { passed: true, exitCode: 0, checks };
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  }
}
