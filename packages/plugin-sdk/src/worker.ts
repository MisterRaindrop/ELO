/*
 * Worker lifecycle adapted from ELO's plugin runtime and Orca's worker entry.
 * Copyright (c) 2026 Lovecast Inc. MIT License, see ../NOTICE.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { createPluginHost, type McpToolResult, type PluginHost } from "./host.js";
import { pluginManifestSchema, pluginMcpToolSchema, type PluginManifest, type PluginManifestInput, type PluginToolInputSchema } from "./manifest.js";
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
  type PluginMcpCaller,
  type PluginErrorCode,
  type PluginRequest,
  type PluginResponse,
  type PluginWorkerIdleExit,
} from "./protocol.js";

export type PluginHostCallError = Error & { code: PluginErrorCode; retryable: boolean; retryAfterMs?: number };

/** Handlers for contributions in a plugin manifest. */
export interface PluginWorkerImplementation {
  invokeCommand?(commandId: string, args: Record<string, unknown> | undefined, signal: AbortSignal): unknown;
  handlePanelRequest?(name: string, input: unknown, signal: AbortSignal): unknown;
  callMcpTool?(tool: string, args: Record<string, unknown>, caller: PluginMcpCaller, signal: AbortSignal): McpToolResult | Promise<McpToolResult>;
  dispose?(): unknown;
}

export type TrackBackground = (promise: Promise<unknown>) => void;

export interface PluginWorkerIo {
  send(message: PluginEnvelope): void;
  /** Subscribes to messages from the Hub. */
  receive(listener: (message: unknown) => void): void;
  exit(code: number): void;
}

function processIo(): PluginWorkerIo {
  return {
    send: (message) => { if (process.connected) process.send?.(message, () => undefined); },
    receive: (listener) => { process.on("message", listener); },
    exit: (code) => process.exit(code),
  };
}

const unknownMethod = (method: string): Error => Object.assign(new Error(`unknown request ${method}`), { code: "unknown_method" });

const toMessage = (error: unknown): string => error instanceof Error ? (error.stack ?? error.message) : String(error);
const cancelledHostCall = (): PluginHostCallError => Object.assign(new Error("cancelled"), { code: "cancelled" as const, retryable: false });

/**
 * The plugin's entry: builds the host the worker calls and answers the Hub's requests with the
 * worker `factory` returns. With the default `io` it installs the process handlers (crash → fatal,
 * Hub gone → exit) the way Orca's plugin-host-entry does.
 */
export function runPluginWorker<Settings extends Record<string, unknown>>(
  factory: PluginActivator<Settings>,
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
            code: normalizePluginErrorCode(response.error.code), retryable: response.error.retryable,
            retryAfterMs: response.error.retryAfterMs,
          }) as PluginHostCallError);
        } else {
          resolve(response.result);
        }
      });
      try {
        io.send(pluginRequest(id, method, params));
      } catch (error) {
        pendingHostCalls.delete(id);
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      }
    });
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
      // Host calls inherit cancellation through async work.
      const value = await requestContext.run(controller.signal, () => {
        switch (request.method) {
          case WORKER_METHODS.invokeCommand: {
            const params = pluginWorkerInvokeParamsSchema.parse(request.params);
            if (!implementation.invokeCommand) throw unknownMethod(request.method);
            return implementation.invokeCommand(params.commandId, params.args, controller.signal);
          }
          case WORKER_METHODS.panelRequest: {
            const params = pluginWorkerPanelRequestParamsSchema.parse(request.params);
            if (!implementation.handlePanelRequest) throw unknownMethod(request.method);
            return implementation.handlePanelRequest(params.name, params.input, controller.signal);
          }
          case WORKER_METHODS.mcpCall: {
            const params = pluginWorkerMcpCallParamsSchema.parse(request.params);
            if (!implementation.callMcpTool) throw unknownMethod(request.method);
            return implementation.callMcpTool(params.tool, params.args, params.caller, controller.signal);
          }
          default:
            throw unknownMethod(request.method);
        }
      });
      if (!controller.signal.aborted) io.send(pluginResult(request.id, value));
    } catch (error) {
      if (controller.signal.aborted) return;
      // A handler's own known `{ code }` reaches the caller; anything else is action_failed.
      const code = error instanceof z.ZodError ? "invalid_params" : typeof error === "object" && error !== null && "code" in error ? (error as { code: unknown }).code : null;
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
          const host = createPluginHost<Settings>({
            call(method, params, signal) {
              const requestSignal = requestContext.getStore();
              const combined = requestSignal && signal ? AbortSignal.any([requestSignal, signal]) : requestSignal ?? signal;
              return hostCall(method, params, combined);
            },
            post: (event, payload) => io.send(pluginEvent(WORKER_EVENTS.panelPost, { event, payload })),
            log,
          });
          worker = Promise.resolve().then(() => factory(host, trackBackground));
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

export type PluginActivator<Settings extends Record<string, unknown> = Record<string, unknown>> =
  (host: PluginHost<Settings>, trackBackground: TrackBackground) => PluginWorkerImplementation | Promise<PluginWorkerImplementation>;

export interface PluginDefinition<Settings extends Record<string, unknown> = Record<string, unknown>> {
  manifest: PluginManifest;
  activate: PluginActivator<Settings>;
}

/** The manifest can be serialized to moshi-plugin.json. Run activate through runPluginWorker. */
export function definePlugin<Settings extends Record<string, unknown> = Record<string, unknown>>(
  definition: { manifest: PluginManifestInput; activate: PluginActivator<Settings> },
): PluginDefinition<Settings> {
  return { manifest: pluginManifestSchema.parse(definition.manifest), activate: definition.activate };
}

type ToolProperty = PluginToolInputSchema["properties"][string];
type ToolPropertyInput = Omit<ToolProperty, "enum"> & { enum?: readonly string[] };
type ToolInput = {
  type: "object";
  properties: Readonly<Record<string, ToolPropertyInput>>;
  required?: readonly string[];
};

type ToolValue<Property extends ToolPropertyInput> =
  Property extends { type: "array" } ? string[]
  : Property extends { type: "boolean" } ? boolean
  : Property extends { type: "number" | "integer" } ? number
  : Property extends { enum: readonly (infer Value extends string)[] } ? Value
  : Property extends { type: "string" } ? string
  : string | string[] | number | boolean;

type RequiredToolKeys<Schema extends ToolInput> = Schema extends { required: readonly (infer Key)[] }
  ? Extract<Key, keyof Schema["properties"]>
  : never;

export type McpToolArgs<Schema extends ToolInput> =
  { [Key in RequiredToolKeys<Schema>]: ToolValue<Schema["properties"][Key]> } &
  { [Key in Exclude<keyof Schema["properties"], RequiredToolKeys<Schema>>]?: ToolValue<Schema["properties"][Key]> };

function toolArgument(property: ToolProperty): z.ZodType {
  switch (property.type) {
    case "string":
      if (property.enum) return z.enum(property.enum);
      return property.maxLength === undefined ? z.string() : z.string().max(property.maxLength);
    case "integer":
    case "number": {
      let number = property.type === "integer" ? z.number().int() : z.number();
      if (property.minimum !== undefined) number = number.min(property.minimum);
      if (property.maximum !== undefined) number = number.max(property.maximum);
      return number;
    }
    case "boolean":
      return z.boolean();
    case "array":
      return z.array(z.string()).max(1_000);
  }
}

/** Produces a serializable manifest contribution and an argument-checked handler. */
export function defineMcpTool<const Schema extends ToolInput>(
  contribution: Omit<z.input<typeof pluginMcpToolSchema>, "inputSchema"> & { inputSchema: Schema },
  handler: (args: McpToolArgs<Schema>, caller: PluginMcpCaller, signal?: AbortSignal) => McpToolResult | Promise<McpToolResult>,
) {
  const tool = pluginMcpToolSchema.parse(contribution);
  const required = new Set(tool.inputSchema.required);
  const shape = Object.fromEntries(Object.entries(tool.inputSchema.properties).map(([name, property]) => {
    const field = toolArgument(property);
    return [name, required.has(name) ? field : field.optional()];
  }));
  const schema = z.object(shape);
  return {
    contribution: tool,
    async call(args: Record<string, unknown>, caller: PluginMcpCaller, signal?: AbortSignal): Promise<McpToolResult> {
      signal?.throwIfAborted();
      const parsed = schema.safeParse(args);
      if (!parsed.success) throw Object.assign(new Error(parsed.error.message), { code: "invalid_params" });
      return handler(parsed.data as McpToolArgs<Schema>, caller, signal);
    },
  };
}

export type {
  AgentSessionInfo, CompleteRequest, McpHostStatus, McpToolResult, ModelBudgetSnapshot, ModelPurpose,
  ModelStatus, ModelStatusReason, PluginHost, PluginHostInfo, RemoteEntry, RemoteListRequest, RemoteReadRequest, RemoteReadResult,
} from "./host.js";
export type { PluginEnvelope, PluginErrorCode, PluginMcpCaller } from "./protocol.js";
