import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import type { HostRecord } from "../../../shared/contracts";

export interface RemoteCommandOptions {
  /** Explicitly safe to repeat after an unknown outcome on the direct transport. */
  retryableRead?: boolean;
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RemoteCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface RemoteCommandRunner {
  run(
    host: HostRecord,
    argv: readonly string[],
    options?: RemoteCommandOptions,
  ): Promise<RemoteCommandResult>;
}

export interface SshRouteOwner {
  route: "direct" | "uplink";
  generation: number;
  signal?: AbortSignal;
  reportStall(): void;
}

export interface RemoteStreamOptions {
  signal?: AbortSignal;
  onRoute?(owner: SshRouteOwner): void;
  extraSshArgs?: readonly string[];
}

/** Starts a long-lived remote process whose stdin/stdout stay connected (an Agent's stdio protocol). */
export interface RemoteProcessSpawner {
  spawnStream(
    host: HostRecord,
    argv: readonly string[],
    options?: RemoteStreamOptions,
  ): Promise<ChildProcessWithoutNullStreams>;
}

export interface RemoteFileTransport {
  uploadFile(host: HostRecord, localPath: string, remotePath: string, options?: {
    signal?: AbortSignal;
    onProgress?: (sent: number, total: number) => void;
  }): Promise<void>;
  downloadFile(host: HostRecord, remotePath: string, localPath: string, options?: { signal?: AbortSignal }): Promise<void>;
}

export interface LocalProcessRunner {
  run(
    file: string,
    args: readonly string[],
    options: RemoteCommandOptions,
  ): Promise<RemoteCommandResult>;
}

export class RemoteCommandError extends Error {
  constructor(
    message: string,
    readonly exitCode?: number,
  ) {
    super(message);
    this.name = "RemoteCommandError";
  }
}

export class ExecFileProcessRunner implements LocalProcessRunner {
  run(
    file: string,
    args: readonly string[],
    options: RemoteCommandOptions,
  ): Promise<RemoteCommandResult> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        file,
        [...args],
        {
          encoding: "utf8",
          timeout: options.timeoutMs ?? 20_000,
          signal: options.signal,
          maxBuffer: 16 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          if (error) {
            // Do not surface `error.cmd`; it may contain the initial prompt.
            reject(
              new RemoteCommandError(
                "The remote SSH command failed",
                typeof error.code === "number" ? error.code : undefined,
              ),
            );
            return;
          }
          resolve({ stdout, stderr, exitCode: 0 });
        },
      );

      child.stdin?.on("error", () => undefined);
      if (options.stdin !== undefined) child.stdin?.end(options.stdin);
    });
  }
}

/**
 * Executes a remote argv over the system SSH client. OpenSSH transports a
 * remote command as one shell string, so every argument is encoded centrally
 * as one POSIX-shell word. Callers never interpolate user input themselves.
 */
export class OpenSshRunner implements RemoteCommandRunner, RemoteProcessSpawner {
  constructor(
    private readonly processRunner: LocalProcessRunner = new ExecFileProcessRunner(),
    private readonly sshPath = "/usr/bin/ssh",
  ) {}

  run(
    host: HostRecord,
    argv: readonly string[],
    options: RemoteCommandOptions = {},
  ): Promise<RemoteCommandResult> {
    return this.processRunner.run(this.sshPath, this.sshArgs(host, argv), options);
  }

  async spawnStream(
    host: HostRecord,
    argv: readonly string[],
    options?: RemoteStreamOptions,
  ): Promise<ChildProcessWithoutNullStreams> {
    const extraSshArgs = options?.extraSshArgs ?? [];
    if (extraSshArgs.some((part) => part.includes("\0"))) {
      throw new RemoteCommandError("Extra SSH arguments are invalid");
    }
    // Keepalives notice a dropped network; a one-shot command has its own timeout instead.
    return spawn(
      this.sshPath,
      [
        ...extraSshArgs,
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=4",
        ...this.sshArgs(host, argv),
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
  }

  private sshArgs(host: HostRecord, argv: readonly string[]): string[] {
    validateHostForSsh(host);
    if (argv.length === 0 || argv.some((part) => part.includes("\0"))) {
      throw new RemoteCommandError("Remote command arguments are invalid");
    }

    const sshArgs = [
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "ConnectionAttempts=1",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-p",
      String(host.sshPort),
    ];
    if (host.privateKeyPath) sshArgs.push("-i", host.privateKeyPath);
    sshArgs.push(
      "--",
      `${host.username}@${host.address}`,
      serializeRemoteArgv(argv),
    );
    return sshArgs;
  }
}

export function serializeRemoteArgv(argv: readonly string[]): string {
  return argv.map(quotePosixWord).join(" ");
}

function quotePosixWord(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function validateHostForSsh(host: HostRecord): void {
  if (!/^[A-Za-z0-9._-]+$/.test(host.username)) {
    throw new RemoteCommandError("SSH username contains unsupported characters");
  }
  if (!/^[A-Za-z0-9._:%[\]-]+$/.test(host.address)) {
    throw new RemoteCommandError("SSH address contains unsupported characters");
  }
  if (!Number.isInteger(host.sshPort) || host.sshPort < 1 || host.sshPort > 65_535) {
    throw new RemoteCommandError("SSH port is invalid");
  }
}
