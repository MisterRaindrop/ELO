/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/shared/plugins/frames/plugin-protocol.ts
 * and src/shared/plugins/workers/plugin-host-protocol.ts: one wire envelope for the worker's fork
 * channel and for panel frames, and the worker's lifecycle traffic on it. The tag field is `moshi`.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see ../NOTICE.
 */
import { z } from "zod";

export const PLUGIN_PROTOCOL_VERSION = 1;

/** Open set on the wire: a plugin treats a code it does not know as `action_failed`. */
export const PLUGIN_ERROR_CODES = [
  "invalid_request", "invalid_params", "unknown_method", "capability_denied", "not_permitted",
  "rate_limited", "unavailable", "action_failed", "cancelled", "timeout", "too_large", "invalid_output",
] as const;
export type PluginErrorCode = (typeof PLUGIN_ERROR_CODES)[number];

const RETRYABLE: ReadonlySet<string> = new Set<PluginErrorCode>(["rate_limited", "unavailable", "timeout"]);

export type PluginError = { code: PluginErrorCode; message: string; retryable: boolean; retryAfterMs?: number };

export function normalizePluginErrorCode(code: unknown): PluginErrorCode {
  return PLUGIN_ERROR_CODES.find((known) => known === code) ?? "action_failed";
}

export function pluginError(code: unknown, message: string, retryAfterMs?: number): PluginError {
  const known = normalizePluginErrorCode(code);
  return { code: known, message: message.slice(0, 8192), retryable: RETRYABLE.has(known), ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
}

const idSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const nameSchema = z.string().min(1).max(128);

export const pluginErrorSchema = z.object({
  code: z.string().max(64),
  message: z.string().max(8192),
  retryable: z.boolean(),
  retryAfterMs: z.number().int().nonnegative().optional(),
});

export const pluginEnvelopeSchema = z.discriminatedUnion("kind", [
  z.object({ moshi: z.literal(PLUGIN_PROTOCOL_VERSION), kind: z.literal("req"), id: idSchema, method: nameSchema, params: z.unknown().optional() }),
  z.object({ moshi: z.literal(PLUGIN_PROTOCOL_VERSION), kind: z.literal("res"), id: idSchema, result: z.unknown().optional(), error: pluginErrorSchema.optional() }),
  z.object({ moshi: z.literal(PLUGIN_PROTOCOL_VERSION), kind: z.literal("evt"), event: nameSchema, payload: z.unknown().optional() }),
  z.object({ moshi: z.literal(PLUGIN_PROTOCOL_VERSION), kind: z.literal("cancel"), id: idSchema }),
]);

export type PluginEnvelope = z.infer<typeof pluginEnvelopeSchema>;
export type PluginRequest = Extract<PluginEnvelope, { kind: "req" }>;
export type PluginResponse = Extract<PluginEnvelope, { kind: "res" }>;
export type PluginEvent = Extract<PluginEnvelope, { kind: "evt" }>;

export function readPluginEnvelope(data: unknown): PluginEnvelope | null {
  const parsed = pluginEnvelopeSchema.safeParse(data);
  return parsed.success ? parsed.data : null;
}

export const pluginRequest = (id: number, method: string, params?: unknown): PluginRequest =>
  ({ moshi: PLUGIN_PROTOCOL_VERSION, kind: "req", id, method, params });
export const pluginResult = (id: number, result: unknown): PluginResponse =>
  ({ moshi: PLUGIN_PROTOCOL_VERSION, kind: "res", id, result });
export const pluginFailure = (id: number, error: PluginError): PluginResponse =>
  ({ moshi: PLUGIN_PROTOCOL_VERSION, kind: "res", id, error });
export const pluginEvent = (event: string, payload?: unknown): PluginEvent =>
  ({ moshi: PLUGIN_PROTOCOL_VERSION, kind: "evt", event, payload });
export const pluginCancel = (id: number): Extract<PluginEnvelope, { kind: "cancel" }> =>
  ({ moshi: PLUGIN_PROTOCOL_VERSION, kind: "cancel", id });

// ---- The worker's fork channel (Orca's plugin-host-protocol.ts) ----

export const WORKER_EVENTS = {
  /** host → worker: {@link PluginWorkerInit}. */
  init: "init",
  /** worker → host: the worker is listening. */
  ready: "ready",
  log: "log",
  fatal: "fatal",
  shutdown: "shutdown",
  /** worker → host: {@link PluginWorkerPanelPost}. */
  panelPost: "panel.post",
} as const;

/** host → worker requests, answered with a `res`. */
export const WORKER_METHODS = {
  invokeCommand: "command.invoke",
  panelRequest: "panel.request",
  mcpCall: "mcp.call",
  canIdleExit: "worker.canIdleExit",
} as const;

export const pluginWorkerIdleExitSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), retryAfterMs: z.number().int().min(1).max(2_147_483_647) }),
]);
export type PluginWorkerIdleExit = z.infer<typeof pluginWorkerIdleExitSchema>;

export const pluginWorkerInitSchema = z.object({
  pluginId: z.string().min(1).max(200),
  /** The plugin's data directory, so the worker has it before its first host call. */
  dataDir: z.string().min(1).max(4096),
});
export type PluginWorkerInit = z.infer<typeof pluginWorkerInitSchema>;

export const pluginWorkerInvokeParamsSchema = z.object({ commandId: z.string().min(1).max(128), args: z.record(z.string(), z.unknown()).optional() });
export const pluginWorkerPanelRequestParamsSchema = z.object({ name: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/u), input: z.unknown().optional() });
export const pluginMcpCallerSchema = z.object({
  label: z.string().max(200),
  /** Explicit scope: fail-closed so unknown/dropped fields can never escalate to local-full. */
  scope: z.enum(["local-full", "kb-remote"]),
  hostId: z.string().max(200).optional(),
  /** Only honored when explicitly enabled by main process for a specific remote host. */
  allowCrossHostRaw: z.boolean().optional(),
  /** Earliest raw timestamp (ms) a replaced remote host may read when cross-host raw is off. */
  minRawAt: z.number().int().nonnegative().optional(),
  /** Optional display label of the answering Mac (for multi-Mac transparency). */
  macLabel: z.string().max(200).optional(),
}).strict();
export type PluginMcpCaller = z.infer<typeof pluginMcpCallerSchema>;

export const pluginWorkerMcpCallParamsSchema = z.object({
  tool: z.string().min(1).max(64),
  args: z.record(z.string(), z.unknown()),
  caller: pluginMcpCallerSchema,
}).strict();
