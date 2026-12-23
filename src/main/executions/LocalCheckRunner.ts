import type { Language } from "../../shared/contracts";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { loginEnvironment } from "../login-environment";

function resolveLocalCheckShell(): { shell: string; args: (command: string) => string[] } {
  if (process.platform === "win32") {
    const comspec = process.env.ComSpec || process.env.COMSPEC || "cmd.exe";
    return { shell: comspec, args: (command) => ["/d", "/s", "/c", command] };
  }
  const shell = existsSync("/bin/zsh") ? "/bin/zsh" : existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
  return { shell, args: (command) => [shell.endsWith("/sh") ? "-c" : "-lc", command] };
}

const MAX_OUTPUT = 1_000_000;
const SIGKILL_ESCALATION_MS = 500;
const SIGKILL_WAIT_MS = 500;
const PROCESS_POLL_INTERVAL_MS = 25;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForProcessGroupExit(pid: number, maxWaitMs: number): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (isProcessGroupAlive(pid)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return !isProcessGroupAlive(pid);
    }
    await sleep(Math.min(PROCESS_POLL_INTERVAL_MS, remaining));
  }
  return true;
}

async function killProcessGroupAndWait(pid: number | undefined): Promise<void> {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") {
      return;
    }
  }
  if (await waitForProcessGroupExit(pid, SIGKILL_ESCALATION_MS)) {
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") {
      return;
    }
  }
  await waitForProcessGroupExit(pid, SIGKILL_WAIT_MS);
}

/** Runs a native execution's acceptance command outside the Agent process. */
export async function runLocalCheck(
  cwd: string,
  command: string,
  timeoutMs: number,
  signal?: AbortSignal,
  language?: Language,
): Promise<{ exitCode: number; output: string }> {
  if (signal?.aborted) {
    return { exitCode: 130, output: (language === "en" ? "Moshi: Acceptance check canceled." : "Moshi: 验收命令已取消。") };
  }
  const env = await loginEnvironment();
  if (signal?.aborted) {
    return { exitCode: 130, output: (language === "en" ? "Moshi: Acceptance check canceled." : "Moshi: 验收命令已取消。") };
  }

  return new Promise((resolve, reject) => {
    const { shell, args } = resolveLocalCheckShell();
    const child = spawn(shell, args(command), { cwd, env, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    const pgid = child.pid;
    let output = "";
    let settled = false;
    let aborted = false;
    let terminatedBySignalOrTimeout = false;
    let resolveChildClosed!: () => void;
    const childClosed = new Promise<void>((done) => {
      resolveChildClosed = done;
    });

    const append = (chunk: Buffer): void => {
      output = `${output}${chunk.toString("utf8")}`.slice(-MAX_OUTPUT);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);

    const cleanupListeners = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const startTermination = (): void => {
      if (terminatedBySignalOrTimeout || settled) return;
      terminatedBySignalOrTimeout = true;
      cleanupListeners();

      if (!pgid) {
        try {
          child.kill("SIGTERM");
        } catch {
          // Child already exited
        }
      }

      const groupKilled = killProcessGroupAndWait(pgid);
      void Promise.all([childClosed, groupKilled]).then(() => {
        if (settled) return;
        settled = true;
        if (aborted) {
          resolve({ exitCode: 130, output: `${output}\nMoshi: ${language === "en" ? "Acceptance check canceled." : "验收命令已取消。"}`.trim() });
          return;
        }
        resolve({ exitCode: 124, output: `${output}\nMoshi: ${language === "en" ? "Acceptance check timed out." : "验收命令超时。"}`.trim() });
      });
    };

    const onAbort = (): void => {
      if (settled || terminatedBySignalOrTimeout) return;
      aborted = true;
      startTermination();
    };

    const timer = setTimeout(() => {
      if (settled || terminatedBySignalOrTimeout) return;
      startTermination();
    }, timeoutMs);

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.on("error", (error) => {
      resolveChildClosed();
      if (settled || terminatedBySignalOrTimeout) return;
      settled = true;
      cleanupListeners();
      reject(error);
    });

    child.on("close", (code, closeSignal) => {
      resolveChildClosed();
      if (settled || terminatedBySignalOrTimeout) return;
      settled = true;
      cleanupListeners();
      resolve({ exitCode: typeof code === "number" ? code : closeSignal ? 128 : 1, output: output.trim() });
    });
  });
}
