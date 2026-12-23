/*
 * Adapted from Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/launch/
 * daemon-launched-child.ts and daemon-launched-child-spawn.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 *
 * Start a detached daemon that outlives Moshi. Node uses ELECTRON_RUN_AS_NODE=1 to avoid
 * Electron's display setup, with IPC readiness and a startup stderr pipe. Native daemons
 * report readiness on stdout and keep stderr open to a private log file for their lifetime.
 * Release the parent's process references on readiness so Moshi can exit. Exit code 20 (or the
 * endpoint-unavailable message) means another daemon holds the endpoint: adopt that one. Cut from
 * Orca: AppImage, systemd scopes, relocated executables, malloc tunables, exit records.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, openSync, readSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { daemonEndpointPaths, type DaemonEndpointPaths } from "../../daemon/daemon-paths";
import { ensurePrivateDir, PRIVATE_FILE_MODE, supportsPosixFileModes } from "../../daemon/endpoint/daemon-private-file-modes";
import { DAEMON_EXIT_ENDPOINT_OCCUPIED } from "../../daemon/endpoint/daemon-endpoint-ownership";
import type { DaemonReadyMessage } from "../../daemon/daemon-main";
import { PROTOCOL_VERSION } from "../../daemon/protocol/daemon-protocol";
import type { LaunchTarget } from "./launch-target";

/** Default readiness budget. */
export const DAEMON_CHILD_STARTUP_TIMEOUT_MS = 10_000;
const DAEMON_CHILD_TERMINATION_GRACE_MS = 5_000;
const STARTUP_STDERR_MAX_BYTES = 8192;
const STARTUP_STDOUT_MAX_BYTES = 8192;
// Idle terminal polling churns short-lived strings; uncapped, V8 grows the young generation.
export const DAEMON_V8_FLAGS = ["--max-semi-space-size=4"] as const;

export class DaemonEndpointOccupiedError extends Error {
  constructor(options?: ErrorOptions) {
    super("Another daemon holds the endpoint", options);
    this.name = "DaemonEndpointOccupiedError";
  }
}

type DaemonLaunchEndpointOptions = {
  runtimeDir: string;
  daemonVersion: string;
  /** Extra daemon arguments (tests: --history-flush-ms, --no-restore, ...). */
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
  startupTimeoutMs?: number;
};

export type DaemonLaunchOptions = DaemonLaunchEndpointOptions & (
  | { target: LaunchTarget }
  // Existing Node callers still supply a built daemon-entry.js and optional Electron executable.
  | { entryPath: string; execPath?: string }
);

export type LaunchedDaemon = { pid: number; ready: DaemonReadyMessage };

export async function launchDaemon(options: DaemonLaunchOptions): Promise<LaunchedDaemon> {
  const runtimeDir = resolve(options.runtimeDir);
  const paths = daemonEndpointPaths(runtimeDir, options.daemonVersion);
  ensurePrivateDir(runtimeDir);
  const launchNonce = randomUUID();
  const target: LaunchTarget = "target" in options ? options.target : {
    kind: "node", engine: "node", executable: options.execPath ?? process.execPath, entryPath: options.entryPath,
  };
  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), ...target.env };
  const native = target.kind === "rust";
  if (native) {
    delete env.ELECTRON_RUN_AS_NODE;
    // Rust and the parent must agree on the short socket directory even with a custom child env.
    env.TMPDIR = tmpdir();
  } else {
    env.ELECTRON_RUN_AS_NODE = "1";
  }
  const args = [
    "--runtime-dir", runtimeDir,
    // WP-12 derives the socket from daemon-version. Pass the same name explicitly for launchers
    // that support --socket-name, and check the actual path in the readiness reply.
    ...(native ? ["--socket-name", `${paths.name}.sock`] : []),
    "--daemon-version", options.daemonVersion,
    "--launch-nonce", launchNonce,
    "--ready", native ? "stdout" : "ipc",
    ...(options.extraArgs ?? []),
  ];
  const logFd = native ? openSync(paths.logPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    PRIVATE_FILE_MODE) : undefined;
  let logOffset: number | undefined;
  let child: ChildProcess;
  try {
    if (logFd !== undefined) {
      const log = fstatSync(logFd);
      if (!log.isFile()) throw new Error(`Expected a regular Rust daemon log: ${paths.logPath}`);
      if (supportsPosixFileModes() && (log.mode & 0o7777) !== PRIVATE_FILE_MODE) {
        fchmodSync(logFd, PRIVATE_FILE_MODE);
      }
      logOffset = log.size;
    }
    child = spawn(
      native ? target.binaryPath : target.executable,
      native ? ["daemon", ...(target.args ?? []), ...args] : [...DAEMON_V8_FLAGS, target.entryPath, ...args],
      {
        env,
        // Durable cwd: a detached daemon outlives whatever directory Moshi was started from.
        cwd: runtimeDir,
        detached: true,
        windowsHide: true,
        stdio: logFd === undefined ? ["ignore", "ignore", "pipe", "ipc"] : ["ignore", "pipe", logFd],
      },
    );
  } finally {
    // The detached child has its own copy of the log FD.
    if (logFd !== undefined) closeSync(logFd);
  }
  return waitForReady(child, options.startupTimeoutMs ?? DAEMON_CHILD_STARTUP_TIMEOUT_MS, paths, launchNonce, logOffset);
}

function startupLogTail(path: string, offset: number): string {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const log = fstatSync(fd);
      const start = Math.max(offset, log.size - STARTUP_STDERR_MAX_BYTES);
      if (!log.isFile() || log.size <= start) return "";
      const buffer = Buffer.alloc(log.size - start);
      const bytesRead = readSync(fd, buffer, 0, buffer.length, start);
      return buffer.toString("utf8", 0, bytesRead);
    } finally {
      closeSync(fd);
    }
  } catch {
    // The log can be unavailable during a spawn error. Preserve the original failure.
    return "";
  }
}

function waitForReady(
  child: ChildProcess,
  timeoutMs: number,
  paths: DaemonEndpointPaths,
  launchNonce: string,
  logOffset: number | undefined,
): Promise<LaunchedDaemon> {
  let stderr = "";
  const onStderr = (chunk: Buffer): void => {
    stderr = (stderr + chunk.toString("utf8")).slice(-STARTUP_STDERR_MAX_BYTES);
  };
  child.stderr?.on("data", onStderr);
  // A live stderr pipe retains the parent event loop and blocks Electron exit.
  const releaseStderr = (): void => {
    child.stderr?.off("data", onStderr);
    child.stderr?.destroy();
  };
  return new Promise<LaunchedDaemon>((resolve, reject) => {
    let settled = false;
    let occupied = false;
    let stdout = "";
    const exitEvent = logOffset === undefined ? "exit" : "close";
    const cleanup = (): void => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("error", onError);
      child.off(exitEvent, onExit);
      child.stdout?.off("data", onStdout);
      child.stdout?.destroy();
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      releaseStderr();
      const rejectWithDiagnostics = (): void => {
        const tail = (logOffset === undefined ? stderr : startupLogTail(paths.logPath, logOffset)).trim();
        const failure = tail ? new Error(`${error.message}\nDaemon stderr (tail):\n${tail}`, { cause: error }) : error;
        reject(occupied ? new DaemonEndpointOccupiedError({ cause: failure }) : failure);
      };
      terminate(child);
      // A native daemon can publish its socket before readiness. Let the failed child release
      // it so the Node selection does not encounter a still-listening, unverified endpoint.
      if (logOffset !== undefined && !occupied) afterChildExit(child, rejectWithDiagnostics);
      else rejectWithDiagnostics();
    };
    const onMessage = (message: unknown): void => {
      if (!message || typeof message !== "object") return;
      const type = (message as { type?: unknown }).type;
      if (type === "endpoint-unavailable") {
        occupied = (message as { reason?: unknown }).reason === "occupied";
        fail(new Error(`Daemon could not take the endpoint: ${String((message as { reason?: unknown }).reason)}`));
        return;
      }
      if (type !== "ready" || settled) return;
      const ready = message as DaemonReadyMessage;
      if (ready.pid !== child.pid || ready.launchNonce !== launchNonce ||
          ready.daemonVersion !== paths.daemonVersion || ready.protocolVersion !== PROTOCOL_VERSION ||
          ready.socketPath !== paths.socketPath || ready.tokenPath !== paths.tokenPath ||
          !Number.isFinite(ready.startedAtMs)) {
        fail(new Error("Daemon readiness message does not match the launched child or its endpoint"));
        return;
      }
      settled = true;
      cleanup();
      // Release parent event-loop references while the detached daemon keeps running.
      releaseStderr();
      if (child.connected) child.disconnect();
      child.unref();
      resolve({ pid: ready.pid, ready });
    };
    const onStdout = (chunk: string): void => {
      stdout += chunk;
      const newline = stdout.indexOf("\n");
      if ((newline === -1 ? stdout.length : newline) > STARTUP_STDOUT_MAX_BYTES) {
        fail(new Error("Daemon readiness line is too long"));
        return;
      }
      if (newline === -1) return;
      const line = stdout.slice(0, newline);
      const match = /^(MOSHI_DAEMON_READY|MOSHI_DAEMON_UNAVAILABLE) (.+)$/u.exec(line);
      if (!match) {
        fail(new Error("Unexpected Rust daemon startup output"));
        return;
      }
      try {
        const message: unknown = JSON.parse(match[2]);
        if (!message || typeof message !== "object" || Array.isArray(message)) {
          throw new Error("Expected a readiness object");
        }
        const type = match[1] === "MOSHI_DAEMON_READY" ? "ready" : "endpoint-unavailable";
        onMessage({ ...message, type });
      } catch (error) {
        fail(new Error("Invalid Rust daemon readiness message", { cause: error }));
      }
    };
    const onError = (error: Error): void => fail(error);
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      // Exit may settle this wait before the endpoint-unavailable IPC message arrives.
      if (code === DAEMON_EXIT_ENDPOINT_OCCUPIED) occupied = true;
      fail(new Error(signal ? `Daemon exited during startup on ${signal}` : `Daemon exited during startup with code ${code}`));
    };
    const timer = setTimeout(() => fail(new Error("Daemon startup timed out")), timeoutMs);
    child.on("message", onMessage);
    child.on("error", onError);
    child.on(exitEvent, onExit);
    child.stdout?.setEncoding("utf8").on("data", onStdout);
  });
}

function afterChildExit(child: ChildProcess, done: () => void): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
    done();
    return;
  }
  const finish = (): void => {
    clearTimeout(deadline);
    child.off("exit", finish);
    done();
  };
  const deadline = setTimeout(finish, DAEMON_CHILD_TERMINATION_GRACE_MS + 1_000);
  child.once("exit", finish);
}

function terminate(child: ChildProcess): void {
  if (child.exitCode === null && child.signalCode === null && child.pid) {
    // On Windows Node terminates the child immediately. The running daemon's
    // normal shutdown uses the authenticated control connection on every platform.
    try {
      child.kill();
    } catch {
      // Already gone.
    }
    if (process.platform !== "win32") {
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }, DAEMON_CHILD_TERMINATION_GRACE_MS);
      timer.unref();
    }
  }
  if (child.connected) child.disconnect();
  child.unref();
}
