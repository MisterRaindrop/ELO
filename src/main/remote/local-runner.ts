import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { homedir } from "node:os";
import type { HostRecord } from "../../shared/contracts";
import { hostSessionKeeper, isLocalHost } from "../../shared/session-keeper";
import { ExecFileProcessRunner, RemoteCommandError, type LocalProcessRunner } from "../providers/ccmux/ssh-runner";
import { remoteExecutablePath } from "../remote-environment";
import { killProcessTree } from "../terminal/process-tree";
import { buildWindowsCommand } from "../terminal/windows-command";
import type { RemoteCommandOptions, RemoteCommandResult, RemoteCommandRunner } from "./index";

const POSIX_SCRIPT = `cd "$HOME" 2>/dev/null; export PATH='${remoteExecutablePath}':"$PATH"; exec "$@"`;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

interface LocalCommandRunnerOptions {
  platform?: NodeJS.Platform;
  spawn?: (file: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
  env?: NodeJS.ProcessEnv;
  homeDirectory?: string;
  isFile?: (path: string) => boolean;
  killTree?: typeof killProcessTree;
}

/**
 * Runs a host argv locally from the home directory. Unix retains the SSH PATH preamble;
 * Windows uses the inherited PATH and Git for Windows for explicit POSIX shell scripts.
 */
export class LocalCommandRunner implements RemoteCommandRunner {
  private readonly options: LocalCommandRunnerOptions;
  private readonly customRunner?: LocalProcessRunner;

  constructor(options: LocalCommandRunnerOptions | LocalProcessRunner = {}) {
    if ("run" in options) {
      // The desktop still supplies its shared SSH process runner. Use our dedicated
      // spawn path for the default implementation so local commands own their process tree.
      if (!(options instanceof ExecFileProcessRunner) || options.run !== ExecFileProcessRunner.prototype.run) {
        this.customRunner = options;
      }
      this.options = {};
    } else {
      this.options = options;
    }
  }

  async run(_host: HostRecord, argv: readonly string[], options: RemoteCommandOptions = {}): Promise<RemoteCommandResult> {
    if (argv.length === 0) throw new Error("Empty command");
    if (!argv[0] || argv.some((word) => word.includes("\0"))) throw new RemoteCommandError("Invalid local command arguments");
    if (options.signal?.aborted) throw new RemoteCommandError("The local command was canceled");
    const timeoutMs = options.timeoutMs ?? 20_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new RemoteCommandError("Invalid local command timeout");
    const {
      platform = process.platform, spawn: start = spawn, env = process.env,
      homeDirectory = homedir(), isFile, killTree = killProcessTree,
    } = this.options;
    const { file, args, windowsVerbatimArguments } = platform === "win32"
      ? buildWindowsCommand(argv[0], argv.slice(1), { cwd: homeDirectory, env, isFile })
      : { file: "/bin/sh", args: ["-c", POSIX_SCRIPT, "sh", ...argv], windowsVerbatimArguments: undefined };
    if (this.customRunner) return this.customRunner.run(file, args, options);

    let child: ChildProcessWithoutNullStreams;
    try {
      child = start(file, args, {
        env,
        ...(platform === "win32" ? { cwd: homeDirectory, windowsHide: true, windowsVerbatimArguments } : { detached: true }),
      });
    } catch {
      throw new RemoteCommandError("The local command failed to start");
    }

    return new Promise((resolve, reject) => {
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;
      const cleanUp = (): boolean => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        return true;
      };
      const stop = async (error: RemoteCommandError): Promise<void> => {
        if (!cleanUp()) return;
        try {
          await killTree(child, "SIGKILL", { platform });
        } catch {
          // Cleanup remains best-effort when the process exits concurrently.
        } finally {
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          reject(error);
        }
      };
      const onAbort = () => { void stop(new RemoteCommandError("The local command was canceled")); };
      const onOutputLimit = () => { void stop(new RemoteCommandError("The local command produced too much output")); };
      const timer = timeoutMs > 0 ? setTimeout(() => {
        void stop(new RemoteCommandError("The local command timed out"));
      }, timeoutMs) : undefined;
      child.stdout.on("data", (chunk: Buffer) => {
        if (settled) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_OUTPUT_BYTES) onOutputLimit();
        else stdout.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (settled) return;
        stderrBytes += chunk.length;
        if (stderrBytes > MAX_OUTPUT_BYTES) onOutputLimit();
        else stderr.push(chunk);
      });
      child.on("error", () => {
        if (cleanUp()) reject(new RemoteCommandError("The local command failed to start"));
      });
      child.once("close", (code) => {
        if (!cleanUp()) return;
        if (code !== 0) reject(new RemoteCommandError("The local command failed", code ?? undefined));
        else resolve({ stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), exitCode: 0 });
      });
      child.stdin.on("error", () => undefined);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted) onAbort();
      else child.stdin.end(options.stdin);
    });
  }
}

/**
 * Whether Moshi runs a host's commands (Agent records, hook install, Bot acceptance checks) on
 * this Mac rather than over ssh: only for this Mac (`isLocalHost`) when it keeps sessions in the
 * daemon or still has daemon sessions. A Mac that keeps tmux sessions only goes over ssh as before.
 */
export function commandsRunHere(host: HostRecord, localUser: string | undefined, hasDaemonSessions: boolean): boolean {
  return isLocalHost(host, localUser) && (hostSessionKeeper(host, localUser) === "daemon" || hasDaemonSessions);
}

/** A runner that sends each host's commands to `local` when `here(host)`, else to `remote`. */
export function hostRoutedRunner(remote: RemoteCommandRunner, local: RemoteCommandRunner, here: (host: HostRecord) => boolean): RemoteCommandRunner {
  return { run: (host, argv, options) => (here(host) ? local : remote).run(host, argv, options) };
}
