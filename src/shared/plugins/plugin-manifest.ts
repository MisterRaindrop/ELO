/*
 * The manifest follows Orca (https://github.com/stablyai/orca) 0f25432f,
 * src/shared/plugins/manifest/plugin-manifest.ts and the contribution schemas beside it: one strict zod
 * schema shared by every process, so main, the renderer and tests validate a manifest identically.
 * Cut to what Moshi uses (panels, commands, settings) and extended with schedules and mcpTools.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import { z } from "zod";
import { PLUGIN_CAPABILITY_KINDS, type PluginCapabilityKind } from "./plugin-capabilities";

export const PLUGIN_MANIFEST_FILE = "moshi-plugin.json";

const idPattern = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u;
const commandIdPattern = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const semverPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

/** A path inside the plugin's folder: relative, `/`-separated, no `..`, no hidden segments. */
export const pluginRelativePathSchema = z.string().min(1).max(256).refine((value) => {
  if (value.startsWith("/") || value.includes("\\") || value.includes("\0")) return false;
  return value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== ".." && !segment.startsWith("."));
}, "must be a relative path inside the plugin");

const text = (max: number) => z.string().trim().min(1).max(max);

export const pluginPanelSchema = z.object({
  id: z.string().regex(idPattern),
  title: text(40),
  titleEn: text(80).optional(),
  icon: z.enum(["book", "puzzle", "list", "chart"]).optional(),
  entry: pluginRelativePathSchema.refine((value) => /\.html?$/u.test(value), "a panel entry is an HTML file"),
  ui: z.literal("html"),
  /** Where the panel's entry shows: Moshi has only the global entry in the left sidebar. */
  placement: z.literal("global-sidebar"),
}).strict();

export const pluginCommandSchema = z.object({
  id: z.string().regex(commandIdPattern),
  title: text(80),
  titleEn: text(160).optional(),
}).strict();

const settingBase = {
  key: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u),
  title: text(80),
  titleEn: text(160).optional(),
  description: z.string().max(400).optional(),
  descriptionEn: z.string().max(800).optional(),
};

export const pluginSettingSchema = z.discriminatedUnion("type", [
  z.object({ ...settingBase, type: z.literal("boolean"), default: z.boolean() }).strict(),
  z.object({
    ...settingBase, type: z.literal("number"), default: z.number().finite(),
    minimum: z.number().finite().optional(), maximum: z.number().finite().optional(),
  }).strict(),
  z.object({
    ...settingBase, type: z.literal("string"), default: z.string().max(2_000),
    placeholderEn: z.string().max(200).optional(),
    placeholder: z.string().max(200).optional(), maxLength: z.number().int().min(1).max(10_000).optional(),
  }).strict(),
  z.object({ ...settingBase, type: z.literal("stringList"), default: z.array(z.string().max(500)).max(500) }).strict(),
  /** Host ids picked from Moshi's hosts. */
  z.object({ ...settingBase, type: z.literal("hostList"), default: z.array(z.string().max(200)).max(200) }).strict(),
]);

const localTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u, "HH:mm");
const scheduleBase = {
  id: z.string().regex(idPattern),
  title: text(80),
  titleEn: text(160).optional(),
  command: z.string().regex(commandIdPattern),
  /** What happens to an occurrence missed while Moshi was not running (or the Mac slept). */
  misfire: z.enum(["run-once", "skip"]),
};

export const pluginScheduleSchema = z.discriminatedUnion("kind", [
  z.object({ ...scheduleBase, kind: z.literal("interval"), intervalMinutes: z.number().int().min(1).max(43_200) }).strict(),
  z.object({ ...scheduleBase, kind: z.literal("daily"), localTime }).strict(),
  /** weekday: 0 Sunday … 6 Saturday, as Date#getDay. */
  z.object({ ...scheduleBase, kind: z.literal("weekly"), weekday: z.number().int().min(0).max(6), localTime }).strict(),
]);

const toolArgName = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u);
const toolProperty = z.object({
  type: z.enum(["string", "integer", "number", "boolean", "array"]),
  description: z.string().max(400).optional(),
  enum: z.array(z.string().max(100)).min(1).max(50).optional(),
  minimum: z.number().finite().optional(),
  maximum: z.number().finite().optional(),
  maxLength: z.number().int().min(1).max(10_000_000).optional(),
  items: z.object({ type: z.literal("string") }).strict().optional(),
}).strict().superRefine((value, context) => {
  if ((value.type === "array") !== (value.items !== undefined)) context.addIssue({ code: "custom", message: "items goes with type array, and only with it" });
  if (value.enum && value.type !== "string") context.addIssue({ code: "custom", message: "enum is for strings" });
});

/** The subset of JSON Schema a tool's arguments may use; the Hub turns it into the SDK's zod shape. */
export const pluginToolInputSchema = z.object({
  type: z.literal("object"),
  properties: z.record(toolArgName, toolProperty).refine((value) => Object.keys(value).length <= 32, "at most 32 arguments"),
  required: z.array(toolArgName).max(32).optional(),
}).strict().superRefine((value, context) => {
  for (const name of value.required ?? []) {
    if (!Object.hasOwn(value.properties, name)) context.addIssue({ code: "custom", message: `required argument ${name} is not declared` });
  }
});
export type PluginToolInputSchema = z.infer<typeof pluginToolInputSchema>;

export const pluginMcpToolSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{1,63}$/u),
  description: text(1_000),
  /** False marks a tool that writes; MCP clients see it as readOnlyHint. */
  readOnly: z.boolean(),
  /** Declarative remote exposure policy under `kb-remote` scope. Absent defaults to "never" (fail-closed). */
  remote: z.enum(["read", "write", "never"]).optional(),
  inputSchema: pluginToolInputSchema,
}).strict();

const skillSlugPattern = /^[a-z0-9][a-z0-9-]{0,63}$/u;

export const pluginSkillSchema = z.object({
  slug: z.string().regex(skillSlugPattern),
  /** Relative path to the skill directory inside the plugin root (e.g. `skills/kb-lookup`). */
  path: pluginRelativePathSchema,
  name: text(80),
  nameEn: text(120).optional(),
  description: text(400),
  descriptionEn: text(600).optional(),
  /** MCP tools this skill depends on; used to filter/annotate recommendations per host policy. */
  requiresTools: z.array(z.string().regex(/^[a-z][a-z0-9_]{1,63}$/u)).max(16).default([]),
  /** Whether this skill is usable on a remote host under `kb-remote` (subject to write policy). */
  remoteSupported: z.boolean().default(false),
}).strict();
export type PluginSkillContribution = z.infer<typeof pluginSkillSchema>;

export const pluginCapabilitySchema = z.union([
  z.object({
    kind: z.literal("remote:read"),
    /** Globs, each starting with `~/` or `/`; `**` crosses directories, `*` does not. */
    paths: z.array(z.string().min(2).max(256).regex(/^(?:~\/|\/)[^\0]*$/u)).min(1).max(16),
  }).strict(),
  z.object({ kind: z.enum(PLUGIN_CAPABILITY_KINDS.filter((kind): kind is Exclude<PluginCapabilityKind, "remote:read"> => kind !== "remote:read") as [Exclude<PluginCapabilityKind, "remote:read">, ...Array<Exclude<PluginCapabilityKind, "remote:read">>]) }).strict(),
]);

export const pluginManifestSchema = z.object({
  manifestVersion: z.literal(1),
  id: z.string().regex(idPattern),
  publisher: z.string().regex(idPattern),
  name: text(40),
  nameEn: text(80).optional(),
  version: z.string().regex(semverPattern),
  description: z.string().max(1_000).optional(),
  descriptionEn: z.string().max(2_000).optional(),
  engines: z.object({ moshi: z.string().regex(/^>=\d+\.\d+\.\d+$/u) }).strict(),
  /** Only bundled plugins with a worker for now (Orca's other profiles are not ported). */
  execution: z.literal("trusted-worker"),
  pluginApi: z.literal(1),
  main: pluginRelativePathSchema.refine((value) => /\.(?:mjs|js)$/u.test(value), "the worker is a .mjs or .js file"),
  idleShutdownMs: z.number().int().min(1).max(2_147_483_647).optional(),
  contributes: z.object({
    panels: z.array(pluginPanelSchema).max(4).default([]),
    commands: z.array(pluginCommandSchema).max(64).default([]),
    settings: z.array(pluginSettingSchema).max(64).default([]),
    schedules: z.array(pluginScheduleSchema).max(16).default([]),
    mcpTools: z.array(pluginMcpToolSchema).max(32).default([]),
    skills: z.array(pluginSkillSchema).max(32).default([]),
  }).strict(),
  capabilities: z.array(pluginCapabilitySchema).max(32),
}).strict().superRefine((manifest, context) => {
  const duplicates = (label: string, values: string[]): void => {
    const seen = new Set<string>();
    for (const value of values) {
      if (seen.has(value)) context.addIssue({ code: "custom", message: `duplicate ${label} ${value}` });
      seen.add(value);
    }
  };
  const { panels, commands, settings, schedules, mcpTools, skills } = manifest.contributes;
  duplicates("panel", panels.map((panel) => panel.id));
  duplicates("command", commands.map((command) => command.id));
  duplicates("setting", settings.map((setting) => setting.key));
  duplicates("schedule", schedules.map((schedule) => schedule.id));
  duplicates("tool", mcpTools.map((tool) => tool.name));
  duplicates("skill", skills.map((skill) => skill.slug));
  duplicates("capability", manifest.capabilities.map((capability) => capability.kind));
  const declared = new Set(commands.map((command) => command.id));
  for (const schedule of schedules) {
    if (!declared.has(schedule.command)) context.addIssue({ code: "custom", message: `schedule ${schedule.id} runs undeclared command ${schedule.command}` });
  }
  const kinds = new Set(manifest.capabilities.map((capability) => capability.kind));
  if (mcpTools.length && !kinds.has("mcp:provide")) context.addIssue({ code: "custom", message: "mcpTools need the mcp:provide capability" });
  if (settings.length && !kinds.has("settings:own")) context.addIssue({ code: "custom", message: "settings need the settings:own capability" });
  for (const setting of settings) {
    if (setting.type === "number" && ((setting.minimum !== undefined && setting.default < setting.minimum) || (setting.maximum !== undefined && setting.default > setting.maximum))) {
      context.addIssue({ code: "custom", message: `setting ${setting.key} has a default outside its range` });
    }
  }
});

export type PluginManifest = z.infer<typeof pluginManifestSchema>;
export type PluginPanel = z.infer<typeof pluginPanelSchema>;
export type PluginCommand = z.infer<typeof pluginCommandSchema>;
export type PluginSetting = z.infer<typeof pluginSettingSchema>;
export type PluginSchedule = z.infer<typeof pluginScheduleSchema>;
export type PluginMcpTool = z.infer<typeof pluginMcpToolSchema>;
export type PluginCapability = z.infer<typeof pluginCapabilitySchema>;

export type PluginManifestResult = { ok: true; manifest: PluginManifest } | { ok: false; error: string };

/** Validates a parsed `moshi-plugin.json`; the error names the first few problems with their paths. */
export function parsePluginManifest(value: unknown): PluginManifestResult {
  const parsed = pluginManifestSchema.safeParse(value);
  if (parsed.success) return { ok: true, manifest: parsed.data };
  const error = parsed.error.issues.slice(0, 5)
    .map((issue) => `${issue.path.length ? issue.path.join(".") : "(manifest)"}: ${issue.message}`).join("; ");
  return { ok: false, error };
}

/** `<publisher>.<id>`: a plugin's key in settings, storage and the frame partition. */
export function pluginKey(manifest: Pick<PluginManifest, "publisher" | "id">): string {
  return `${manifest.publisher}.${manifest.id}`;
}

/** Schedules and external MCP tools keep their crash supervision even with on-demand startup. */
export function pluginRestartsOnCrash(manifest: PluginManifest): boolean {
  return manifest.contributes.schedules.length > 0 || manifest.contributes.mcpTools.length > 0;
}

export function pluginNeedsEagerStart(manifest: PluginManifest): boolean {
  return manifest.idleShutdownMs === undefined && pluginRestartsOnCrash(manifest);
}

/** @deprecated Use the startup or crash policy explicitly. */
export const pluginNeedsResidentWorker = pluginRestartsOnCrash;

/** Settings as the plugin reads them: the declared defaults with the stored values that still fit. */
export function resolvePluginSettings(settings: readonly PluginSetting[], stored: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const setting of settings) {
    const value = Object.prototype.hasOwnProperty.call(stored, setting.key) ? stored[setting.key] : undefined;
    result[setting.key] = value !== undefined && validPluginSettingValue(setting, value) ? value : setting.default;
  }
  return result;
}

/** Whether `value` is acceptable for `setting` (the type, the range, the list caps). */
export function validPluginSettingValue(setting: PluginSetting, value: unknown): boolean {
  switch (setting.type) {
    case "boolean": return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        && (setting.minimum === undefined || value >= setting.minimum) && (setting.maximum === undefined || value <= setting.maximum);
    case "string": return typeof value === "string" && value.length <= (setting.maxLength ?? 2_000);
    case "stringList": return Array.isArray(value) && value.length <= 500 && value.every((item) => typeof item === "string" && item.length <= 500);
    case "hostList": return Array.isArray(value) && value.length <= 200 && value.every((item) => typeof item === "string" && item.length > 0 && item.length <= 200);
  }
}
