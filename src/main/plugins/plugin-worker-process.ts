/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/main/plugins/workers/parent-process/
 * plugin-host-process.ts, plugin-worker-env.ts, plugin-worker-requests.ts, plugin-worker-host-calls.ts
 * and plugin-worker-output-buffer.ts: fork the worker with an allowlisted environment, wait for
 * `ready`, answer its host calls through one chokepoint, and time out, cancel and reject cleanly.
 * Moshi changes: SSH_AUTH_SOCK and every agent or session variable stay out of the environment (the
 * worker never gets ssh credentials, DESIGN §8.1), and the plugin's own entry is the forked file.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import { fork, spawn, type ChildProcess } from "node:child_process";
import { realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { Readable } from "node:stream";
import { wrapCommandAsync } from "../sandbox";
import { MAX_WORKER_BYTES, MAX_WORKER_CALLS, PluginWorkerOutbox } from "./plugin-worker-outbox";
import { redactSecrets } from "../../shared/secret-policy";
import {
  estimatePluginPayloadBytes,
  idleShutdownGraceMs,
  MAX_PLUGIN_RESPONSE_BYTES,
  normalizePluginErrorCode,
  pluginCancel,
  pluginEvent,
  pluginOutcomeResponse,
  pluginRequest,
  pluginWorkerFatalSchema,
  pluginWorkerLogSchema,
  pluginWorkerPanelPostSchema,
  pluginWorkerReadySchema,
  PLUGIN_WORKER_READY_TIMEOUT_MS,
  PLUGIN_WORKER_SHUTDOWN_GRACE_MS,
  readPluginEnvelope,
  WORKER_EVENTS,
  WORKER_METHODS,
  type PluginEnvelope,
  type PluginErrorCode,
  type PluginHostCallOutcome,
  type PluginWorkerPanelPost,
} from "../../shared/plugins/plugin-protocol";

const WORKER_ENV_ALLOWLIST = ["PATH", "HOME", "TMPDIR", "LANG", "NODE_ENV"] as const;

export function buildPluginWorkerEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  plugin?: { pluginId: string; dataDir: string },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of WORKER_ENV_ALLOWLIST) {
    const value = baseEnv[key];
    if (typeof value === "string") env[key] = value;
  }
  // Workers have no terminal; a git credential prompt would hang.
  env.GIT_TERMINAL_PROMPT = "0";
  env.ELECTRON_RUN_AS_NODE = "1";
  // These values come from the launch configuration, never from the parent's ELO_* variables.
  if (plugin) {
    env.ELO_PLUGIN_ID = plugin.pluginId;
    env.ELO_PLUGIN_DATA_DIR = plugin.dataDir;
  }
  return env;
}

export type PluginWorkerRequestError = Error & { code: PluginErrorCode };

export function requestError(code: PluginErrorCode, message: string): PluginWorkerRequestError {
  return Object.assign(new Error(message), { code });
}

export interface StartPluginWorkerOptions {
  pluginId: string;
  /** The worker's entry file, outside app.asar. */
  entryPath: string;
  cwd: string;
  dataDir: string;
  /** Required isolation for third-party workers. The package is mounted read-only. */
  sandbox?: { pluginRoot: string };
  executeHostCall(method: string, params: unknown, signal: AbortSignal): Promise<PluginHostCallOutcome>;
  onPanelPost?(post: PluginWorkerPanelPost): void;
  log(level: "info" | "warn" | "error", message: string): void;
  readyTimeoutMs?: number;
  hostCallTimeoutMs?: number;
  maxResponseBytes?: number;
  /** Combined request payload budget in each direction, per worker. */
  maxInFlightBytes?: number;
  startupSignal?: AbortSignal;
  /** Tests: fork another executable or supply the source environment to sanitize. */
  forkOptions?: { execPath?: string; env?: Record<string, string> };
}

export interface PluginWorkerHandle {
  request(method: string, params: unknown, timeoutMs: number, label: string, signal?: AbortSignal): Promise<unknown>;
  dispose(intent?: PluginWorkerStopIntent): Promise<void>;
  kill(): void;
  onExit(callback: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  readonly pid: number | undefined;
}

export type PluginWorkerStopIntent = "disable" | "reload" | "appQuit" | "idle";

export function workerStopReason(intent: PluginWorkerStopIntent): string {
  switch (intent) {
    case "disable": return "插件已停用";
    case "reload": return "插件后台程序正在重启";
    case "appQuit": return "Moshi 正在退出";
    case "idle": return "插件后台程序正在空闲退出";
  }
}

const OUTPUT_LINE_LIMIT = 8192;
const HOST_CALL_TIMEOUT_MS = 5 * 60_000;
const PROBE_TRANSPORT_TIMEOUT_MS = 5_000;
const TIMED_OUT_WORKER_GRACE_MS = 250;

/** A worker's stdout and stderr go to the plugin log, a line at a time, each line bounded. */
function pipeOutput(stream: Readable | null, level: "info" | "error", log: StartPluginWorkerOptions["log"]): void {
  if (!stream) return;
  let buffered = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffered += chunk;
    let newline = buffered.indexOf("\n");
    while (newline !== -1) {
      const line = buffered.slice(0, newline);
      if (line.trim()) log(level, line.slice(0, OUTPUT_LINE_LIMIT));
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
    }
    if (buffered.length > OUTPUT_LINE_LIMIT) {
      log(level, `${buffered.slice(0, OUTPUT_LINE_LIMIT)}… [truncated]`);
      buffered = "";
    }
  });
  stream.on("end", () => { if (buffered.trim()) log(level, buffered.slice(0, OUTPUT_LINE_LIMIT)); buffered = ""; });
}

export async function startPluginWorker(options: StartPluginWorkerOptions): Promise<PluginWorkerHandle> {
  const { pluginId, startupSignal } = options;
  const log: StartPluginWorkerOptions["log"] = (level, message) => options.log(level, redactSecrets(message));
  const maxResponseBytes = options.maxResponseBytes ?? MAX_PLUGIN_RESPONSE_BYTES;
  const byteBudget = Math.min(options.maxInFlightBytes ?? MAX_WORKER_BYTES, MAX_WORKER_BYTES);
  startupSignal?.throwIfAborted();
  const tag = `[plugin:${pluginId}]`;
  const readyTimeoutMs = options.readyTimeoutMs ?? PLUGIN_WORKER_READY_TIMEOUT_MS;
  const forkStarted = performance.now();
  // Attach process listeners synchronously after spawn (an ENOENT error is
  // delivered on nextTick, which may run before an await continuation).
  const spawnWorker = await preparePluginWorker(options);
  const child = spawnWorker();
  pipeOutput(child.stdout, "info", log);
  pipeOutput(child.stderr, "error", log);

  let pendingBytes = 0;
  let hostCallBytes = 0;
  const pending = new Map<number, { bytes: number; resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const hostCalls = new Map<number, { controller: AbortController; timer: ReturnType<typeof setTimeout> }>();
  const exitCallbacks: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  let nextId = 0;
  let exited = false;
  let exitInfo: [number | null, NodeJS.Signals | null] = [null, null];
  let disposed = false;
  let hostCallsClosed = false;
  let probe: { id: number; timer: ReturnType<typeof setTimeout> } | undefined;
  let spawnedAt = forkStarted;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let killAt = Infinity;
  const terminated = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => { if (child.pid === undefined) resolve(); });
  });
  child.once("spawn", () => { spawnedAt = performance.now(); });

  const takePending = (id: number) => {
    const entry = pending.get(id);
    if (entry) {
      pending.delete(id);
      pendingBytes -= entry.bytes;
      clearTimeout(entry.timer);
    }
    return entry;
  };
  const rejectAll = (reason: string): void => {
    for (const id of pending.keys()) {
      outbox.removeRequest(id);
      takePending(id)!.reject(requestError("unavailable", reason));
    }
    if (probe) {
      clearTimeout(probe.timer);
      outbox.removeRequest(probe.id);
      probe = undefined;
    }
  };
  const cancelHostCalls = (): void => {
    for (const { controller, timer } of hostCalls.values()) {
      clearTimeout(timer);
      controller.abort();
    }
    hostCalls.clear();
    hostCallBytes = 0;
  };
  const failChannel = (reason = "worker IPC channel failed"): void => {
    if (exited || hostCallsClosed && !child.connected) return;
    hostCallsClosed = true;
    outbox.close();
    rejectAll(`${tag} ${reason}`);
    cancelHostCalls();
    child.kill("SIGKILL");
  };
  const outbox = new PluginWorkerOutbox(child, failChannel);
  const send = (message: PluginEnvelope): void => {
    if (outbox.send(message)) return;
    if (message.kind === "res" && !message.error) {
      const tooLarge = estimatePluginPayloadBytes(message, MAX_WORKER_BYTES) > MAX_WORKER_BYTES;
      if (outbox.send(pluginOutcomeResponse(message.id, tooLarge
        ? { ok: false, code: "too_large", error: "plugin host response exceeds IPC budget" }
        : { ok: false, code: "rate_limited", error: "plugin IPC channel busy" }))) return;
    }
    // Even the reserved control queue is saturated. Never drop a response silently.
    failChannel();
  };
  const checkResponsive = (): void => {
    if (probe || exited || disposed || hostCallsClosed) return;
    // Both runtimes suppress cancelled responses. An idle reply (even "busy") proves
    // that the event loop is alive. Avoid terminating unrelated work on RPC timeout.
    const id = nextId++;
    // Backpressure can delay even reserved control traffic. Give the transport
    // its own deadline and only time the worker once Node has flushed the probe.
    probe = { id, timer: setTimeout(() => {
      const reason = "worker IPC probe write timed out";
      log("warn", reason);
      failChannel(reason);
    }, PROBE_TRANSPORT_TIMEOUT_MS) };
    const queued = outbox.send(pluginRequest(id, WORKER_METHODS.canIdleExit, {}), undefined, () => {
      if (probe?.id !== id) return; // A response or teardown can race the send callback.
      clearTimeout(probe.timer);
      probe.timer = setTimeout(() => {
        log("warn", "worker unresponsive after request cancellation");
        child.kill("SIGKILL");
      }, TIMED_OUT_WORKER_GRACE_MS);
    });
    if (!queued) failChannel();
  };
  const dispose = (intent: PluginWorkerStopIntent = "appQuit"): Promise<void> => {
    if (exited) return terminated;
    if (intent !== "idle" && !hostCallsClosed) {
      hostCallsClosed = true;
      cancelHostCalls();
    }
    if (!disposed) {
      disposed = true;
      rejectAll(workerStopReason(intent));
      send(pluginEvent(WORKER_EVENTS.shutdown));
    }
    const grace = intent === "idle" ? idleShutdownGraceMs : PLUGIN_WORKER_SHUTDOWN_GRACE_MS;
    const deadline = performance.now() + grace;
    if (deadline < killAt) {
      killAt = deadline;
      clearTimeout(killTimer);
      killTimer = setTimeout(() => child.kill("SIGKILL"), grace);
    }
    return terminated;
  };

  child.on("exit", (code, signal) => {
    exited = true;
    exitInfo = [code, signal];
    clearTimeout(killTimer);
    outbox.close();
    rejectAll(`${tag} worker exited before responding`);
    cancelHostCalls();
    for (const callback of exitCallbacks.splice(0)) callback(code, signal);
  });
  child.on("disconnect", () => {
    // The channel may close while the process lives on; kill it so supervision sees an exit.
    hostCallsClosed = true;
    outbox.close();
    rejectAll(`${tag} worker disconnected before responding`);
    cancelHostCalls();
    if (!exited && !disposed) child.kill("SIGKILL");
  });

  let abortStartup: (() => void) | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    const timer = setTimeout(() => {
      fail(new Error(`${tag} worker did not become ready within ${readyTimeoutMs}ms`));
      child.kill("SIGKILL");
    }, readyTimeoutMs);
    abortStartup = () => {
      fail(startupSignal?.reason);
      void dispose();
    };
    startupSignal?.addEventListener("abort", abortStartup, { once: true });
    child.on("error", (error) => {
      fail(new Error(`${tag} worker process error: ${error.message}`));
      failChannel();
    });
    child.on("exit", (code) => fail(new Error(`${tag} worker exited before ready (code ${code})`)));
    child.on("message", (raw) => {
      const message = readPluginEnvelope(raw);
      if (!message) { log("warn", "ignoring malformed worker message"); return; }
      switch (message.kind) {
        case "res": {
          if (message.id === probe?.id) {
            clearTimeout(probe.timer);
            probe = undefined;
            return;
          }
          const entry = takePending(message.id);
          if (!entry) return;
          if (message.error) {
            entry.reject(requestError(normalizePluginErrorCode(message.error.code), redactSecrets(message.error.message || "plugin request failed")));
          } else if (estimatePluginPayloadBytes(message.result, maxResponseBytes) > maxResponseBytes) {
            log("warn", `rejected oversized worker response (> ${maxResponseBytes} bytes)`);
            entry.reject(requestError("too_large", `plugin response exceeded ${maxResponseBytes} bytes`));
          } else {
            entry.resolve(message.result);
          }
          return;
        }
        case "req": {
          const { id } = message;
          if (hostCalls.has(id)) return;
          if (hostCallsClosed) {
            send(pluginOutcomeResponse(id, { ok: false, code: "unavailable", error: "plugin worker is shutting down" }));
            return;
          }
          if (hostCalls.size >= MAX_WORKER_CALLS) {
            send(pluginOutcomeResponse(id, { ok: false, code: "rate_limited", error: "too many in-flight plugin host calls" }));
            return;
          }
          const bytes = estimatePluginPayloadBytes(message, byteBudget);
          if (bytes > byteBudget) {
            send(pluginOutcomeResponse(id, { ok: false, code: "too_large", error: "plugin host call exceeds byte limit" }));
            return;
          }
          if (hostCallBytes + bytes > byteBudget) {
            send(pluginOutcomeResponse(id, { ok: false, code: "rate_limited", error: "plugin host calls exceeded byte budget" }));
            return;
          }
          const controller = new AbortController();
          const timer = setTimeout(() => {
            controller.abort();
            send(pluginOutcomeResponse(id, { ok: false, code: "timeout", error: "plugin host call timed out" }));
          }, options.hostCallTimeoutMs ?? HOST_CALL_TIMEOUT_MS);
          hostCallBytes += bytes;
          hostCalls.set(id, { controller, timer });
          void (async () => {
            let outcome: PluginHostCallOutcome;
            try {
              outcome = await options.executeHostCall(message.method, message.params, controller.signal);
            } catch {
              outcome = { ok: false, code: "action_failed", error: "plugin host call failed" };
            } finally {
              clearTimeout(timer);
              if (hostCalls.delete(id)) hostCallBytes -= bytes;
            }
            if (!controller.signal.aborted) send(pluginOutcomeResponse(id, outcome));
          })();
          return;
        }
        case "cancel": {
          const call = hostCalls.get(message.id);
          // Keep its slot until the operation settles, even when it ignores cancellation.
          if (call) {
            clearTimeout(call.timer);
            call.controller.abort();
          }
          return;
        }
        case "evt":
          break;
      }
      if (message.event === WORKER_EVENTS.ready) {
        if (!settled) {
          const payload = pluginWorkerReadySchema.safeParse(message.payload);
          if (!payload.success) return;
          const now = performance.now();
          const initMs = payload.data.initMs;
          log("info", `worker startup fork=${(spawnedAt - forkStarted).toFixed(1)}ms ready=${(now - spawnedAt).toFixed(1)}ms init=${initMs?.toFixed(1) ?? "n/a"}${initMs === undefined ? "" : "ms"}`);
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      } else if (message.event === WORKER_EVENTS.log) {
        const parsed = pluginWorkerLogSchema.safeParse(message.payload);
        if (parsed.success) log(parsed.data.level, parsed.data.message);
      } else if (message.event === WORKER_EVENTS.panelPost) {
        const parsed = pluginWorkerPanelPostSchema.safeParse(message.payload);
        if (parsed.success && !disposed && !hostCallsClosed) {
          if (estimatePluginPayloadBytes(parsed.data.payload, maxResponseBytes) > maxResponseBytes) {
            log("warn", `dropped oversized panel push (> ${maxResponseBytes} bytes)`);
          } else {
            options.onPanelPost?.(parsed.data);
          }
        }
      } else if (message.event === WORKER_EVENTS.fatal) {
        const parsed = pluginWorkerFatalSchema.safeParse(message.payload);
        const error = redactSecrets(parsed.success ? parsed.data.error : "unknown error");
        log("error", `worker crashed: ${error}`);
        fail(new Error(`${tag} worker crashed: ${error.split("\n")[0]}`));
        rejectAll(`${tag} worker crashed`);
        child.kill("SIGKILL");
      }
    });
    send(pluginEvent(WORKER_EVENTS.init, { pluginId, dataDir: options.dataDir }));
  });
  try {
    await ready;
  } catch (error) {
    // A failed handshake can leave a live PID until the kill has actually taken effect.
    await terminated;
    throw error;
  } finally {
    if (abortStartup) startupSignal?.removeEventListener("abort", abortStartup);
  }

  return {
    get pid() { return child.pid; },
    request(method, params, timeoutMs, label, signal) {
      if (exited || disposed || hostCallsClosed || probe) return Promise.reject(requestError("unavailable", `${tag} worker is not running`));
      if (signal?.aborted) return Promise.reject(requestError("cancelled", `${tag} ${label} was cancelled`));
      const busy = () => requestError("rate_limited", `${tag} too many in-flight plugin requests`);
      if (pending.size >= MAX_WORKER_CALLS) return Promise.reject(busy());
      const id = nextId++;
      const message = pluginRequest(id, method, params);
      const bytes = estimatePluginPayloadBytes(message, byteBudget);
      if (bytes > byteBudget) return Promise.reject(requestError("too_large", `${tag} request exceeds byte limit`));
      if (pendingBytes + bytes > byteBudget) return Promise.reject(busy());
      return new Promise<unknown>((resolve, reject) => {
        const stop = (error: PluginWorkerRequestError): boolean => {
          const entry = takePending(id);
          if (!entry) return false;
          entry.reject(error);
          if (outbox.removeRequest(id)) return false;
          send(pluginCancel(id));
          return true;
        };
        const onAbort = (): void => { stop(requestError("cancelled", `${tag} ${label} was cancelled`)); };
        const timer = setTimeout(() => {
          const sent = stop(requestError("timeout", `${tag} ${label} timed out after ${timeoutMs}ms`));
          if (sent && method !== WORKER_METHODS.canIdleExit) checkResponsive();
        }, timeoutMs);
        signal?.addEventListener("abort", onAbort, { once: true });
        pendingBytes += bytes;
        pending.set(id, {
          resolve: (value) => { signal?.removeEventListener("abort", onAbort); resolve(value); },
          reject: (error) => { signal?.removeEventListener("abort", onAbort); reject(error); },
          timer, bytes,
        });
        if (!outbox.send(message, bytes)) takePending(id)?.reject(busy());
      });
    },
    dispose,
    kill() {
      if (!exited) child.kill("SIGKILL");
    },
    onExit(callback) {
      if (exited) callback(exitInfo[0], exitInfo[1]);
      else exitCallbacks.push(callback);
    },
  };
}

async function preparePluginWorker(options: StartPluginWorkerOptions): Promise<() => ChildProcess> {
  const env = buildPluginWorkerEnv(options.forkOptions?.env, options);
  const execPath = options.forkOptions?.execPath ?? process.execPath;
  if (!options.sandbox) return () => {
    options.startupSignal?.throwIfAborted();
    return fork(options.entryPath, [], {
      env, execPath, cwd: options.cwd,
      // Parent inspector and loader flags must not reach plugin code.
      execArgv: [],
      serialization: "advanced",
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
  };

  const executable = await realpath(execPath);
  options.startupSignal?.throwIfAborted();
  const executableDir = dirname(executable);
  const contents = dirname(executableDir);
  // Electron needs its bundled libraries as well as the executable.
  const runtime = basename(executableDir) === "MacOS" && basename(contents) === "Contents" ? contents
    : process.platform === "linux" && process.versions.electron && !options.forkOptions?.execPath ? executableDir : executable;
  // wrapCommandAsync shares the backend's cached probe, never its per-launch grants or FDs.
  const command = await wrapCommandAsync(executable, [options.entryPath], {
    workspaceRoot: options.dataDir,
    mode: "workspace-write",
    required: true,
    networkAccess: "none",
    additionalReadPaths: [options.sandbox.pluginRoot, runtime],
  }, { env: { ...env, HOME: options.dataDir } });
  const cleanup = (): void => {
    try { command.cleanup?.(); } catch { options.log("warn", "无法清理插件沙箱资源"); }
  };
  return () => {
    try {
      options.startupSignal?.throwIfAborted();
      const child = spawn(command.command, command.args, {
        env: command.env, cwd: command.cwd, serialization: "advanced",
        // Sandbox setup may reserve fd 3. Node passes the actual IPC fd in its environment.
        stdio: ["ignore", "pipe", "pipe", ...(command.extraStdio ?? []), "ipc"],
      });
      child.once("close", cleanup);
      return child;
    } catch (error) {
      cleanup();
      throw error;
    }
  };
}
