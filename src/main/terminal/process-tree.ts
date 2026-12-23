import { execFile, type ChildProcess } from "node:child_process";
import { win32 } from "node:path";

interface ProcessTreeOptions {
  platform?: NodeJS.Platform;
  kill?: (pid: number, signal: NodeJS.Signals) => boolean;
  execFile?: (
    file: string, args: string[], options: { windowsHide: boolean; timeout: number }, callback: (error: Error | null) => void,
  ) => unknown;
}

/** POSIX callers must spawn the child with detached: true to give it its own process group. */
export async function killProcessTree(
  child: Pick<ChildProcess, "pid" | "kill">,
  signal: NodeJS.Signals = "SIGTERM",
  options: ProcessTreeOptions = {},
): Promise<void> {
  const { platform = process.platform, kill = process.kill, execFile: run = execFile } = options;
  const pid = child.pid;
  if (pid && platform === "win32") {
    const systemRoot = process.env.SystemRoot;
    const taskkill = systemRoot ? win32.join(systemRoot, "System32", "taskkill.exe") : "taskkill.exe";
    const killed = await new Promise<boolean>((resolve) => {
      try {
        run(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 5_000 }, (error) => resolve(!error));
      } catch {
        resolve(false);
      }
    });
    if (killed) return;
  } else if (pid) {
    try {
      if (kill(-pid, signal)) return;
    } catch {
      // The group can already have exited, or the child was not a group leader.
    }
  }

  try {
    if (platform === "win32") child.kill();
    else child.kill(signal);
  } catch {
    // The child can exit during cleanup.
  }
}
