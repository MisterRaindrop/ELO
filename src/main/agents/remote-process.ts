import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

/**
 * A process handle available at once for a child that starts asynchronously (an SSH invocation
 * needs its credential environment first). Input written early is buffered; output, exit and
 * errors are forwarded once the real child exists. Satisfies the Agent SDK's `SpawnedProcess`.
 */
export class DeferredProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  private child?: ChildProcessWithoutNullStreams;

  constructor(start: Promise<ChildProcessWithoutNullStreams>) {
    super();
    start.then((child) => {
      this.child = child;
      if (this.killed) child.kill("SIGTERM");
      this.stdin.pipe(child.stdin);
      child.stdout.pipe(this.stdout);
      child.stderr.pipe(this.stderr);
      child.stdin.on("error", () => undefined);
      child.once("error", (error) => this.emit("error", error));
      child.once("exit", (code, signal) => {
        this.exitCode = code;
        this.signalCode = signal;
        this.emit("exit", code, signal);
      });
      child.once("close", (code, signal) => {
        this.exitCode = code;
        this.signalCode = signal;
        this.emit("close", code, signal);
      });
    }, (error: unknown) => {
      this.exitCode = 1;
      this.stdout.end();
      this.emit("error", error instanceof Error ? error : new Error(String(error)));
      this.emit("exit", 1, null);
      this.emit("close", 1, null);
    });
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.killed = true;
    return this.child ? this.child.kill(signal) : true;
  }
}

/** Shell-free `cd <dir> && exec env NAME=value … <command> <args>` on the remote host. */
export function remoteExecArgv(cwd: string, command: readonly string[], env: Record<string, string> = {}): string[] {
  return ["bash", "-lc", 'cd -- "$1" && shift && exec env "$@"', "moshi-agent", cwd,
    ...Object.entries(env).map(([name, value]) => `${name}=${value}`), ...command];
}

/**
 * As `remoteExecArgv`, for a command that also needs secret variables. An argument shows in the process
 * list of both machines, so these are written to its stdin first (`stdinEnv`). `env` wins over them.
 */
export function remoteExecWithStdinEnvArgv(cwd: string, command: readonly string[], env?: Record<string, string>): string[] {
  const argv = remoteExecArgv(cwd, command, env);
  argv[2] = 'cd -- "$1" && shift && while IFS= read -r line && [ -n "$line" ]; do export "$(printf %b "$line")"; done && exec env "$@"';
  return argv;
}

/** One `NAME=value` a line, escaped for `printf %b`, then an empty line. */
export function stdinEnv(env: Record<string, string>): string {
  const lines = Object.entries(env).map(([name, value]) => `${name}=${value}`.replaceAll("\\", "\\\\").replaceAll("\n", "\\n"));
  return [...lines, "", ""].join("\n");
}
