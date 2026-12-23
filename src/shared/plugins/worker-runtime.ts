/*
 * The worker side of the fork channel follows Orca (https://github.com/stablyai/orca) 0f25432f,
 * src/main/plugins/workers/child-runtime/plugin-host-runtime.ts and plugin-host-entry.ts: host calls
 * are `req`s answered by `res`, host requests are dispatched to the plugin, a crash is reported as
 * `fatal`, and the worker exits when the Hub goes away. Instead of Orca's `activate(orca)`, a Moshi
 * plugin's entry calls `runPluginWorker((host) => worker)` and is itself the forked file.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 *
 * Runs under ELECTRON_RUN_AS_NODE: imports must stay Electron-free.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { KnowledgeHost, KnowledgeWorker } from "../../../plugins/knowledge/src/host-api";
import {
  normalizePluginErrorCode,
  pluginCancel,
  pluginError,
  pluginEvent,
  pluginFailure,
  pluginRequest,
  pluginResult,
  pluginWorkerInitSchema,
  pluginWorkerInvokeParamsSchema,
  pluginWorkerMcpCallParamsSchema,
  pluginWorkerPanelRequestParamsSchema,
  readPluginEnvelope,
  WORKER_EVENTS,
  WORKER_METHODS,
  type PluginEnvelope,
  type PluginErrorCode,
  type PluginRequest,
  type PluginResponse,
  type PluginWorkerIdleExit,
} from "./plugin-protocol";

export type PluginHostCallError = Error & { code: PluginErrorCode; retryable: boolean };

/** What a worker may also implement: called on the Hub's shutdown before the process exits. */
export type PluginWorkerImplementation = KnowledgeWorker & { dispose?(): unknown };

export type TrackBackground = (promise: Promise<unknown>) => void;

export interface PluginWorkerIo {
  send(message: PluginEnvelope): void;
  /** Subscribes to messages from the Hub. */
  receive(listener: (message: unknown) => void): void;
  exit(code: number): void;
}

function processIo(): PluginWorkerIo {
  return {
    send: (message) => { try { process.send?.(message); } catch { /* the channel is gone */ } },
    receive: (listener) => { process.on("message", listener); },
    exit: (code) => process.exit(code),
  };
}

const toMessage = (error: unknown): string => error instanceof Error ? (error.stack ?? error.message) : String(error);
const cancelledHostCall = (): PluginHostCallError => Object.assign(new Error("cancelled"), { code: "cancelled" as const, retryable: false });

/**
 * The plugin's entry: builds the host the worker calls and answers the Hub's requests with the
 * worker `factory` returns. With the default `io` it installs the process handlers (crash → fatal,
 * Hub gone → exit) the way Orca's plugin-host-entry does.
 */
export function runPluginWorker(
  factory: (host: KnowledgeHost, trackBackground: TrackBackground) => PluginWorkerImplementation | Promise<PluginWorkerImplementation>,
  given?: PluginWorkerIo,
): { handleMessage(raw: unknown): Promise<void> } {
  const io = given ?? processIo();
  const pendingHostCalls = new Map<number, (response: PluginResponse) => void>();
  const requests = new Map<number, AbortController>();
  const requestContext = new AsyncLocalStorage<AbortSignal>();
  const background = new Set<Promise<unknown>>();
  let nextHostCallId = 0;
  let worker: Promise<PluginWorkerImplementation> | undefined;
  let initialized = false;
  let shuttingDown = false;

  const trackBackground: TrackBackground = (promise) => {
    if (background.has(promise)) return;
    background.add(promise);
    const release = () => { background.delete(promise); };
    void promise.then(release, release);
  };

  const log = (level: "info" | "warn" | "error", message: string): void =>
    io.send(pluginEvent(WORKER_EVENTS.log, { level, message: String(message).slice(0, 8192) }));

  function hostCall(method: string, params?: unknown, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(cancelledHostCall());
    const id = nextHostCallId++;
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        if (pendingHostCalls.delete(id)) {
          io.send(pluginCancel(id));
          reject(cancelledHostCall());
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      pendingHostCalls.set(id, (response) => {
        signal?.removeEventListener("abort", onAbort);
        if (response.error) {
          reject(Object.assign(new Error(response.error.message), {
            code: normalizePluginErrorCode(response.error.code), retryable: response.error.retryable === true,
          }) as PluginHostCallError);
        } else {
          resolve(response.result);
        }
      });
      io.send(pluginRequest(id, method, params));
    });
  }

  function makeHost(dataDir: string): KnowledgeHost {
    const call = <T>(method: string, params?: unknown, signal?: AbortSignal): Promise<T> => hostCall(method, params, signal) as Promise<T>;
    const nothing = (method: string, params?: unknown): Promise<void> => hostCall(method, params).then(() => undefined);
    return Object.freeze({
      hosts: { list: () => call("hosts.list", {}) },
      remote: {
        list: (request) => call("remote.list", request),
        readFile: (request) => call("remote.readFile", request),
        readWrittenFile: (request) => call("remote.readWrittenFile", request),
      },
      agents: { listSessions: (request) => call("agents.listSessions", request ?? {}) },
      storage: {
        dataDir: async () => dataDir,
        get: <T>(key: string) => call<T | undefined>("storage.get", { key }).then((value) => value ?? undefined),
        set: (key: string, value: unknown) => nothing("storage.set", { key, value }),
      },
      secrets: {
        get: (key: string) => call<string | null | undefined>("secrets.get", { key }).then((value) => value ?? undefined),
        set: (key: string, value: string) => nothing("secrets.set", { key, value }),
        delete: (key: string) => nothing("secrets.delete", { key }),
      },
      settings: { get: () => call("settings.get", {}) },
      model: {
        complete: (request, options) => {
          const requestSignal = requestContext.getStore();
          const signal = options?.signal;
          return call("model.complete", request, requestSignal && signal ? AbortSignal.any([requestSignal, signal]) : requestSignal ?? signal);
        },
        status: () => call("model.status"),
      },
      mcp: { status: () => call("mcp.status") },
      notifications: { show: (title: string, body?: string) => nothing("notifications.show", body === undefined ? { title } : { title, body }) },
      badge: { set: (count: number) => nothing("badge.set", { count }) },
      panels: { post: (event: string, payload?: unknown) => io.send(pluginEvent(WORKER_EVENTS.panelPost, { event, payload })) },
      log,
    } satisfies KnowledgeHost);
  }

  async function answer(request: PluginRequest): Promise<void> {
    const ready = worker;
    if (!ready || shuttingDown) {
      io.send(pluginFailure(request.id, pluginError("unavailable", shuttingDown ? "worker is shutting down" : "worker is not initialized")));
      return;
    }
    if (request.method === WORKER_METHODS.canIdleExit) {
      const result: PluginWorkerIdleExit = !initialized || requests.size || background.size || pendingHostCalls.size
        ? { ok: false, retryAfterMs: 5_000 }
        : { ok: true };
      io.send(pluginResult(request.id, result));
      return;
    }
    if (requests.has(request.id)) return;
    const controller = new AbortController();
    requests.set(request.id, controller);
    try {
      const implementation = await ready;
      if (controller.signal.aborted) return;
      // Model calls inherit cancellation through async work.
      const value = await requestContext.run(controller.signal, () => {
        switch (request.method) {
          case WORKER_METHODS.invokeCommand: {
            const params = pluginWorkerInvokeParamsSchema.parse(request.params);
            return implementation.invokeCommand(params.commandId, params.args);
          }
          case WORKER_METHODS.panelRequest: {
            const params = pluginWorkerPanelRequestParamsSchema.parse(request.params);
            return implementation.handlePanelRequest(params.name, params.input);
          }
          case WORKER_METHODS.mcpCall: {
            const params = pluginWorkerMcpCallParamsSchema.parse(request.params);
            return implementation.callMcpTool(params.tool, params.args, params.caller, controller.signal);
          }
          default:
            throw Object.assign(new Error(`unknown request ${request.method}`), { code: "unknown_method" });
        }
      });
      if (!controller.signal.aborted) io.send(pluginResult(request.id, value));
    } catch (error) {
      if (controller.signal.aborted) return;
      // A handler's own known `{ code }` reaches the caller; anything else is action_failed.
      const code = typeof error === "object" && error !== null && "code" in error ? (error as { code: unknown }).code : null;
      io.send(pluginFailure(request.id, pluginError(normalizePluginErrorCode(code), error instanceof Error ? error.message : String(error))));
    } finally {
      requests.delete(request.id);
    }
  }

  async function handleMessage(raw: unknown): Promise<void> {
    const message = readPluginEnvelope(raw);
    if (!message) { log("warn", "ignoring malformed message from the Hub"); return; }
    switch (message.kind) {
      case "res": {
        const settle = pendingHostCalls.get(message.id);
        pendingHostCalls.delete(message.id);
        settle?.(message);
        return;
      }
      case "req":
        await answer(message);
        return;
      case "cancel":
        requests.get(message.id)?.abort();
        return;
      case "evt":
        if (message.event === WORKER_EVENTS.shutdown) {
          if (shuttingDown) return;
          shuttingDown = true;
          try { await (await worker)?.dispose?.(); } catch (error) { log("error", toMessage(error)); }
          io.exit(0);
          return;
        }
        if (message.event === WORKER_EVENTS.init && !worker) {
          const init = pluginWorkerInitSchema.safeParse(message.payload);
          if (!init.success) { log("warn", "ignoring malformed init"); return; }
          const initStarted = performance.now();
          worker = Promise.resolve().then(() => factory(makeHost(init.data.dataDir), trackBackground));
          try {
            await worker;
            initialized = true;
            if (!shuttingDown) io.send(pluginEvent(WORKER_EVENTS.ready, { initMs: performance.now() - initStarted }));
          } catch (error) {
            // A worker that cannot start cannot become ready: report and exit without waiting for the timeout.
            io.send(pluginEvent(WORKER_EVENTS.fatal, { error: toMessage(error).slice(0, 8192) }));
            io.exit(1);
          }
        }
    }
  }

  if (!given) installProcessHandlers(io);
  io.receive((raw) => { void handleMessage(raw); });
  return { handleMessage };
}

/** Escaped errors end the worker so the Hub's supervisor restarts it; a vanished Hub ends it too. */
function installProcessHandlers(io: PluginWorkerIo): void {
  const die = (error: unknown): void => {
    try { io.send(pluginEvent(WORKER_EVENTS.fatal, { error: toMessage(error).slice(0, 8192) })); } catch { /* channel gone */ }
    io.exit(1);
  };
  process.on("uncaughtException", die);
  process.on("unhandledRejection", die);
  process.on("disconnect", () => io.exit(0));
}
