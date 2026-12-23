/*
 * The spec table and the capability gate follow Orca (https://github.com/stablyai/orca) 0f25432f,
 * src/shared/plugins/workers/plugin-host-method-spec.ts and
 * src/shared/plugins/capabilities/plugin-capability-gate.ts: one table is the source of truth for
 * every host method (who may call it, what it needs, its params and its result), and a pure,
 * deny-by-default gate reads it. The methods are Moshi's (plugins/knowledge/src/host-api.ts).
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import { z } from "zod";
import type { PluginCapabilityKind } from "./plugin-capabilities";
import type { PluginSurface } from "./plugin-protocol";

export const PLUGIN_READ_MAX_BYTES = 8 * 1024 * 1024;
export const PLUGIN_WRITTEN_FILE_MAX_BYTES = 1024 * 1024;
export const PLUGIN_STORAGE_VALUE_MAX_BYTES = 256 * 1024;
export const PLUGIN_STORAGE_TOTAL_MAX_BYTES = 5 * 1024 * 1024;
export const PLUGIN_STORAGE_MAX_KEYS = 1024;
export const PLUGIN_PANEL_REQUEST_INPUT_MAX_BYTES = 64 * 1024;
export const PLUGIN_PANEL_RESULT_MAX_BYTES = 1024 * 1024;
export const PLUGIN_PANEL_POST_MAX_BYTES = 256 * 1024;
export const PLUGIN_PANEL_POST_RATE_LIMIT = { maxMessages: 200, perMs: 10_000 };

const hostId = z.string().min(1).max(200);
const remotePath = z.string().min(1).max(4096).refine((value) => !value.includes("\0"), "path has a NUL byte");
const key = z.string().min(1).max(256);
const nonNegative = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const remoteEntry = z.object({
  path: z.string(), size: nonNegative, mtimeMs: z.number().finite(), inode: nonNegative.optional(), kind: z.enum(["file", "dir"]),
}).strict();
const readResult = z.object({
  data: z.string(), bytesRead: nonNegative, size: nonNegative, mtimeMs: z.number().finite(), inode: nonNegative.optional(), eof: z.boolean(),
}).strict();

export interface PluginHostMethodSpec {
  /** Null: any plugin may call it from the allowed surfaces. */
  capability: PluginCapabilityKind | null;
  surfaces: readonly PluginSurface[];
  params: z.ZodType;
  result: z.ZodType;
}

const worker = ["worker"] as const;
const modelPurpose = z.enum(["summary", "experience", "skill", "report"]);
const modelBudget = z.object({ used: nonNegative, limit: nonNegative, remaining: nonNegative }).strict();

export const pluginSettingsTargetSchema = z.enum(["knowledge", "providerAccounts", "agents"]);
export type PluginSettingsTarget = z.infer<typeof pluginSettingsTargetSchema>;

export const PLUGIN_HOST_METHODS = {
  "hosts.list": {
    capability: "hosts:read", surfaces: worker, params: z.object({}).strict().optional(),
    result: z.array(z.object({
      hostId: z.string(), name: z.string(), kind: z.enum(["local", "ssh"]), connected: z.boolean(), lastConnectedAt: z.number().optional(),
    }).strict()),
  },
  "remote.list": {
    capability: "remote:read", surfaces: worker,
    params: z.object({
      hostId, path: remotePath, recursive: z.boolean().optional(), sinceMtimeMs: z.number().finite().optional(),
      limit: z.number().int().min(1).max(20_000).optional(),
    }).strict(),
    result: z.object({ entries: z.array(remoteEntry).max(20_000), truncated: z.boolean() }).strict(),
  },
  "remote.readFile": {
    capability: "remote:read", surfaces: worker,
    params: z.object({ hostId, path: remotePath, offset: nonNegative.optional(), maxBytes: z.number().int().min(1).max(PLUGIN_READ_MAX_BYTES).optional() }).strict(),
    result: readResult,
  },
  "remote.readWrittenFile": {
    capability: "remote:read", surfaces: worker,
    params: z.object({ hostId, transcriptPath: remotePath, path: remotePath }).strict(),
    result: readResult,
  },
  "agents.listSessions": {
    capability: "agent:read", surfaces: worker,
    params: z.object({ hostId: hostId.optional(), sinceMs: z.number().finite().optional() }).strict(),
    result: z.array(z.object({
      hostId: z.string(), moshiSessionId: z.string().optional(), agent: z.enum(["claude", "codex"]), agentSessionId: z.string().optional(),
      cwd: z.string().optional(), title: z.string().optional(), transcriptPath: z.string().optional(), state: z.string().optional(), updatedAt: z.number(),
    }).strict()),
  },
  "storage.dataDir": { capability: "storage:own", surfaces: worker, params: z.object({}).strict().optional(), result: z.string().min(1) },
  "storage.get": { capability: "storage:own", surfaces: worker, params: z.object({ key }).strict(), result: z.unknown() },
  "storage.set": { capability: "storage:own", surfaces: worker, params: z.object({ key, value: z.unknown() }).strict(), result: z.undefined().or(z.null()) },
  "secrets.get": { capability: "secrets:own", surfaces: worker, params: z.object({ key: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/u) }).strict(), result: z.string().optional().or(z.null()) },
  "secrets.set": {
    capability: "secrets:own", surfaces: worker,
    params: z.object({ key: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/u), value: z.string().min(1).max(8_192).refine((value) => !value.includes("\0")) }).strict(),
    result: z.undefined().or(z.null()),
  },
  "secrets.delete": { capability: "secrets:own", surfaces: worker, params: z.object({ key: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/u) }).strict(), result: z.undefined().or(z.null()) },
  "settings.get": { capability: "settings:own", surfaces: worker, params: z.object({}).strict().optional(), result: z.record(z.string(), z.unknown()) },
  "model.status": {
    capability: "model:complete", surfaces: worker, params: z.object({}).strict().optional(),
    result: z.object({
      ready: z.boolean(), mode: z.enum(["api", "cli", "none"]), provider: z.string(), model: z.string(),
      reasonCode: z.enum([
        "ready", "missing_model", "invalid_model", "missing_base_url", "invalid_base_url", "missing_key",
        "keychain_error", "settings_error", "cli_ready", "cli_not_consented", "cli_unavailable",
      ]),
      cliFallback: z.object({
        enabled: z.boolean(), consented: z.boolean(), provider: z.enum(["claude", "codex"]).optional(),
        accountId: z.string().optional(), accountLabel: z.string().optional(),
        budgets: z.partialRecord(modelPurpose, modelBudget).optional(),
      }).strict().optional(),
    }).strict(),
  },
  "model.complete": {
    capability: "model:complete", surfaces: worker,
    params: z.object({
      system: z.string().max(64_000), prompt: z.string().min(1).max(400_000), json: z.boolean().optional(),
      maxOutputTokens: z.number().int().min(1).max(32_000).optional(),
      purpose: modelPurpose.optional(),
    }).strict(),
    result: z.string(),
  },
  "mcp.status": {
    capability: "mcp:provide", surfaces: worker, params: z.object({}).strict().optional(),
    result: z.object({
      running: z.boolean(), configured: z.boolean(), mayWrite: z.boolean(), scope: z.enum(["read-only", "read-write"]),
    }).strict(),
  },
  "notifications.show": {
    capability: "notifications:show", surfaces: worker,
    params: z.object({ title: z.string().min(1).max(200), body: z.string().max(2_000).optional() }).strict(),
    result: z.undefined().or(z.null()),
  },
  "badge.set": {
    capability: null, surfaces: worker,
    params: z.object({ count: z.number().int().min(0).max(1_000_000) }).strict(),
    result: z.undefined().or(z.null()),
  },
  /** A panel asks its own plugin's worker (KnowledgeWorker.handlePanelRequest). */
  "plugin.request": {
    capability: null, surfaces: ["panel"],
    params: z.object({
      name: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/u), input: z.unknown().optional(),
      timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
    }).strict(),
    result: z.unknown(),
  },
  /** Opens an http(s) page in the browser; only right after a click in the panel. */
  "shell.openExternal": {
    capability: null, surfaces: ["panel"],
    params: z.object({ url: z.string().url().max(4_096) }).strict(),
    result: z.undefined().or(z.null()),
  },
  /** Authorizes the renderer to open a whitelisted settings page after a click. */
  "shell.openSettings": {
    capability: null, surfaces: ["panel"],
    params: z.object({ target: pluginSettingsTargetSchema }).strict(),
    result: z.undefined().or(z.null()),
  },
} as const satisfies Record<string, PluginHostMethodSpec>;

export type PluginHostMethod = keyof typeof PLUGIN_HOST_METHODS;

export function getPluginHostMethodSpec(method: string): PluginHostMethodSpec | undefined {
  return Object.prototype.hasOwnProperty.call(PLUGIN_HOST_METHODS, method)
    ? PLUGIN_HOST_METHODS[method as PluginHostMethod] : undefined;
}

export type PluginGateDecision =
  | { granted: true; spec: PluginHostMethodSpec }
  | { granted: false; code: "unknown_method" | "not_permitted" | "capability_denied"; error: string };

export interface PluginGateSubject {
  /** Null for an unknown or disabled plugin: it can call nothing. */
  grantedCapabilities: readonly PluginCapabilityKind[] | null;
  surface: PluginSurface;
}

/** Pure and deny-by-default: an unknown method, the wrong surface or a missing capability is refused. */
export function gatePluginHostCall(subject: PluginGateSubject, method: string): PluginGateDecision {
  const spec = getPluginHostMethodSpec(method);
  if (!spec) return { granted: false, code: "unknown_method", error: `unknown host method: ${method}` };
  if (!spec.surfaces.includes(subject.surface)) {
    return { granted: false, code: "not_permitted", error: `method ${method} is not available to plugin ${subject.surface}s` };
  }
  // A disabled or unknown plugin looks the same as one without the capability.
  if (subject.grantedCapabilities === null) return { granted: false, code: "not_permitted", error: "plugin is not enabled" };
  if (spec.capability !== null && !subject.grantedCapabilities.includes(spec.capability)) {
    return { granted: false, code: "capability_denied", error: `plugin does not have the "${spec.capability}" capability` };
  }
  return { granted: true, spec };
}
