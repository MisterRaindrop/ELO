// 设置 › Agent 启动: each catalog Agent's launch defaults (model, thinking depth, permission, extra
// arguments, environment), and which Agent CLIs each host has. The channels are desktop only.
//
// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/shared/agent-launch/choices/tui-agent-launch-defaults.ts (normalizing per-agent arguments
// and environment) and src/renderer/src/components/agent/launch-settings/agent-default-env-draft.ts
// (the environment written as NAME=value words).
import { agentPermissions, isTerminalAgentId, structuredChatPermissions, type StructuredChatAgentId, type TerminalAgentId } from "./agent-catalog";
import { NEW_SESSION_EFFORTS, type NewSessionEffort, type NewSessionPermission } from "./contracts";

export const agentCatalogChannels = {
  /** `{ hostId, refresh? }` → `AgentDetection`: the host's installed Agent CLIs, cached until refreshed. */
  detect: "agent-catalog:detect",
  /** `{ agentId }` → `{ ok, error? }`: runs the catalog Agent's official install command on this Mac. */
  install: "agent-catalog:install",
  defaultsGet: "agent-catalog:defaults-get",
  defaultsSet: "agent-catalog:defaults-set",
} as const;

export const agentCatalogEventChannels = { detectionUpdated: "agent-catalog:detection-updated" } as const;

export const agentCatalogInvokeChannels: readonly string[] = Object.values(agentCatalogChannels);

export interface AgentDetection {
  hostId: string;
  /** Catalog Agents found on the host's PATH (or in the usual install folders). */
  installed: TerminalAgentId[];
  checkedAt: string;
  /** No successful snapshot yet. The host check continues in the background. */
  pending?: true;
  /** The host was removed or its connection identity changed. Drop even a persisted snapshot. */
  invalidated?: true;
  /** The check failed (host offline, ssh refused); `installed` is then empty, not "none installed". */
  error?: string;
}

export interface AgentLaunchDefault {
  /** False hides this Agent from the new-session picker. */
  enabled?: boolean;
  /** Shell-style executable words, replacing the catalog launch command. */
  commandOverride?: string;
  /** A model id of the Agent's CLI; absent: its own default. */
  model?: string;
  effort?: NewSessionEffort;
  /** Absent or "default": no permission flag. */
  permission?: NewSessionPermission;
  /** Extra command-line arguments, written as in a shell (quotes group words). */
  extraArgs?: string;
  /** Environment for the Agent only. */
  env?: Record<string, string>;
}

export interface AgentLaunchDefaults {
  defaultAgent?: TerminalAgentId;
  /** Global default permission for new sessions when an Agent has no per-Agent override; absent or "default" defers to each Agent. */
  defaultPermission?: NewSessionPermission;
  agents: Partial<Record<TerminalAgentId, AgentLaunchDefault>>;
}

const PERMISSIONS: readonly NewSessionPermission[] = ["default", "read-only", "auto", "full"];
const MODEL = /^[A-Za-z0-9._:/@-]{1,160}$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
export const STORED_ENV_VALUE = "__MOSHI_STORED_ENV__";
export const MAX_EXTRA_ARGS = 2_000;
const MAX_ENV_VALUE = 4_000;
const MAX_ENV_ENTRIES = 32;

export function isAgentModelId(value: unknown): value is string {
  return typeof value === "string" && MODEL.test(value);
}

/** Keeps what a launch can use; anything else (an unknown Agent, a bad value) is dropped. */
export function normalizeAgentLaunchDefaults(value: unknown): AgentLaunchDefaults {
  const agents: AgentLaunchDefaults["agents"] = {};
  const record = value && typeof value === "object" ? (value as { agents?: unknown; defaultAgent?: unknown; defaultPermission?: unknown }) : undefined;
  const rawPermission = record?.defaultPermission;
  const defaultPermission = PERMISSIONS.includes(rawPermission as NewSessionPermission) && rawPermission !== "default"
    ? (rawPermission as NewSessionPermission)
    : undefined;
  const hasGlobalPermission = Boolean(defaultPermission);
  const raw = record?.agents;
  if (!raw || typeof raw !== "object") return { agents, ...(defaultPermission ? { defaultPermission } : {}) };
  for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!isTerminalAgentId(id) || !entry || typeof entry !== "object") continue;
    const normalized = normalizeAgentLaunchDefault(entry as Record<string, unknown>, hasGlobalPermission);
    if (Object.keys(normalized).length) agents[id] = normalized;
  }
  const selected = record?.defaultAgent;
  return {
    agents,
    ...(isTerminalAgentId(selected) && agents[selected]?.enabled !== false ? { defaultAgent: selected } : {}),
    ...(defaultPermission ? { defaultPermission } : {}),
  };
}

/**
 * Resolves the effective permission for `agent`: explicit session override > per-Agent default >
 * global `defaultPermission` > "default". Levels unsupported by `agent` fall back to "default" so
 * an unsupported CLI flag is never passed.
 */
export function resolveAgentPermission(
  agent: TerminalAgentId,
  defaults: AgentLaunchDefaults | undefined,
  override?: NewSessionPermission,
): NewSessionPermission {
  const supported = agentPermissions(agent);
  const pick = (candidate: NewSessionPermission | undefined): NewSessionPermission | undefined =>
    candidate && candidate !== "default" && supported.includes(candidate) ? candidate : undefined;
  if (override !== undefined) return pick(override) ?? "default";
  const agentPermission = defaults?.agents[agent]?.permission;
  if (agentPermission !== undefined) return pick(agentPermission) ?? "default";
  return pick(defaults?.defaultPermission) ?? "default";
}

/**
 * Resolves the effective permission for a structured chat (native Claude/Codex or ACP).
 * Unlike terminal CLI launches, ACP chats enforce `read-only`, `auto`, and `full` inside Moshi's
 * permission bridge, so global `auto` or `full` is preserved instead of silently falling back to `default`.
 */
export function resolveStructuredChatPermission(
  agent: StructuredChatAgentId,
  defaults: AgentLaunchDefaults | undefined,
  override?: NewSessionPermission,
): NewSessionPermission {
  const supported = structuredChatPermissions(agent);
  const pick = (candidate: NewSessionPermission | undefined): NewSessionPermission | undefined =>
    candidate && candidate !== "default" && supported.includes(candidate) ? candidate : undefined;
  if (override !== undefined) return pick(override) ?? "default";
  const agentPermission = defaults?.agents[agent]?.permission;
  if (agentPermission !== undefined) return pick(agentPermission) ?? "default";
  return pick(defaults?.defaultPermission) ?? "default";
}

export function parseCommandOverride(text: string): string[] {
  const words = parseExtraArgs(text);
  if (!words[0] || words[0].startsWith("-") || words[0].includes("=")) throw new Error("Invalid executable command");
  return words;
}

function normalizeAgentLaunchDefault(entry: Record<string, unknown>, hasGlobalPermission: boolean): AgentLaunchDefault {
  const result: AgentLaunchDefault = {};
  if (entry.enabled === false) result.enabled = false;
  if (typeof entry.commandOverride === "string" && entry.commandOverride.trim()) {
    try { parseCommandOverride(entry.commandOverride); result.commandOverride = entry.commandOverride.trim(); } catch { /* Invalid command is never launched. */ }
  }
  if (isAgentModelId(entry.model)) result.model = entry.model;
  if (NEW_SESSION_EFFORTS.includes(entry.effort as NewSessionEffort)) result.effort = entry.effort as NewSessionEffort;
  if (
    PERMISSIONS.includes(entry.permission as NewSessionPermission)
    && (hasGlobalPermission || entry.permission !== "default")
  ) {
    result.permission = entry.permission as NewSessionPermission;
  }
  if (typeof entry.extraArgs === "string" && entry.extraArgs.trim() && entry.extraArgs.length <= MAX_EXTRA_ARGS) {
    try {
      parseExtraArgs(entry.extraArgs);
      result.extraArgs = entry.extraArgs.trim();
    } catch {
      // Unbalanced quotes: dropped rather than launched half-read.
    }
  }
  const env = normalizeEnv(entry.env);
  if (Object.keys(env).length) result.env = env;
  return result;
}

function normalizeEnv(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entries = Object.entries(value as Record<string, unknown>)
    .filter((entry): entry is [string, string] => ENV_NAME.test(entry[0]) && typeof entry[1] === "string"
      && entry[1].length <= MAX_ENV_VALUE && !/[\u0000-\u001f\u007f]/u.test(entry[1]))
    .slice(0, MAX_ENV_ENTRIES);
  return Object.fromEntries(entries);
}

/**
 * Splits extra arguments into words as a POSIX shell would read them, without expanding anything:
 * single quotes keep everything, double quotes keep everything but `\"` and `\\`, a backslash
 * outside quotes keeps the next character. Throws on an unclosed quote or a control character.
 * Each word is quoted again before it is typed, so nothing in it reaches the shell unquoted.
 */
export function parseExtraArgs(text: string): string[] {
  if (typeof text !== "string") throw new Error("无效的参数");
  if (text.length > MAX_EXTRA_ARGS) throw new Error(`参数太长（上限 ${MAX_EXTRA_ARGS} 字）`);
  if (/[\u0000-\u0008\u000a-\u001f\u007f]/u.test(text)) throw new Error("参数里不能有换行或控制字符");
  const words: string[] = [];
  let word = "";
  let started = false;
  let quote: "'" | "\"" | undefined;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else word += char;
      continue;
    }
    if (quote === "\"") {
      if (char === "\"") quote = undefined;
      else if (char === "\\" && (text[index + 1] === "\"" || text[index + 1] === "\\")) word += text[++index];
      else word += char;
      continue;
    }
    if (char === " " || char === "\t") {
      if (started) words.push(word);
      word = "";
      started = false;
      continue;
    }
    started = true;
    if (char === "'" || char === "\"") quote = char;
    else if (char === "\\" && index + 1 < text.length) word += text[++index];
    else word += char;
  }
  if (quote) throw new Error("参数里有没闭合的引号");
  if (started) words.push(word);
  return words;
}

/** The environment as one line of NAME=value words, quoted where needed. */
export function formatEnv(env: Readonly<Record<string, string>> | undefined): string {
  return Object.entries(env ?? {})
    .map(([name, value]) => `${name}=${/^[A-Za-z0-9._:/@%+,-]*$/u.test(value) && value ? value : `'${value.replaceAll("'", "'\\''")}'`}`)
    .join(" ");
}

/** Reads NAME=value words (quoted as in a shell); throws on a word that is not NAME=value. */
export function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const word of parseExtraArgs(text)) {
    const at = word.indexOf("=");
    const name = at > 0 ? word.slice(0, at) : "";
    if (!ENV_NAME.test(name)) throw new Error(`“${word.slice(0, 40)}”不是 NAME=value 的写法`);
    env[name] = word.slice(at + 1);
  }
  return env;
}
