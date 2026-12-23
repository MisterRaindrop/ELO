import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { SYSTEM_ACCOUNT_ID } from "../../shared/provider-accounts";
import {
  clampPercent,
  type ProviderQuotaSnapshot,
  type QuotaWindow,
} from "../../shared/rate-limits";
import { isManagedAuthFile } from "../provider-accounts/profile-paths";
import { describeNetworkError, rateLimitFetch } from "./http-fetch";
import { querySqliteReadOnly } from "./sqlite-readonly";
import type { RateLimitFetchOptions, RateLimitProvider } from "./types";
import { isRecord, nonEmptyString, normalizeIsoTimestamp } from "./utils";

export const OPENCODE_GO_USAGE_API_URL = "https://opencode.ai/inference/go/v1/usage";

const OPENCODE_GO_INTEGRATION_ID = "opencode-go";
const OPENCODE_API_KEY_ENV = "OPENCODE_API_KEY";
const AUTH_FILE_NAME = "auth.json";
const MAX_AUTH_FILE_BYTES = 1_000_000;
const MAX_PAYLOAD_CHARS = 1_000_000;
const MAX_ERROR_BODY_CHARS = 4_000;
const API_TIMEOUT_MS = 15_000;

export type OpenCodeGoApiKeyTier =
  | "opencode-auth-content"
  | "opencode-auth-file"
  | "opencode-credential-database"
  | "environment";

export type OpenCodeGoApiKeyResolution =
  | { status: "found"; key: string; tier: OpenCodeGoApiKeyTier }
  | { status: "missing" };

export interface OpenCodeProviderOptions {
  /** Injectable API key resolver for deterministic unit tests. */
  resolveApiKey?: () => Promise<OpenCodeGoApiKeyResolution>;
  /** Injectable fetch function for deterministic unit tests. */
  fetchFn?: typeof fetch;
  endpoint?: string;
  timeoutMs?: number;
  env?: (accountId?: string) => Promise<NodeJS.ProcessEnv> | NodeJS.ProcessEnv;
  now?: () => Date;
}

/** Resolves OpenCode's local XDG data directory (`~/.local/share/opencode` by default). */
export function resolveOpenCodeDataDirectory(
  env: NodeJS.ProcessEnv = process.env,
  homeDirectory?: string,
): string {
  const effectiveHome = homeDirectory ?? env.HOME?.trim() ?? homedir();
  const xdgDataHome = env.XDG_DATA_HOME?.trim();
  return join(xdgDataHome || join(effectiveHome, ".local", "share"), "opencode");
}

function extractCredentialKey(record: unknown): string | undefined {
  if (!isRecord(record)) return undefined;
  if (record.type !== "api" && record.type !== "key") return undefined;
  return nonEmptyString(record.key);
}

function parseAuthContent(content: string | undefined): Record<string, unknown> | undefined {
  if (!content) return undefined;
  try {
    const parsed: unknown = JSON.parse(content);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function readInlineGoKey(env: NodeJS.ProcessEnv): string | undefined {
  return extractCredentialKey(parseAuthContent(env.OPENCODE_AUTH_CONTENT)?.[OPENCODE_GO_INTEGRATION_ID]);
}

async function readAuthFile(authPath: string, profile?: string): Promise<Record<string, unknown> | undefined> {
  if (profile && !await isManagedAuthFile(profile, authPath)) return undefined;
  try {
    const info = await stat(authPath);
    if (!info.isFile() || info.size > MAX_AUTH_FILE_BYTES) return undefined;
    return parseAuthContent(await readFile(authPath, "utf8"));
  } catch {
    return undefined;
  }
}

async function listOpenCodeDatabasePaths(env: NodeJS.ProcessEnv): Promise<string[]> {
  const dataDir = resolveOpenCodeDataDirectory(env);
  const override = env.OPENCODE_DB?.trim();
  if (override) {
    if (override === ":memory:") return [];
    const target = isAbsolute(override) ? override : join(dataDir, override);
    try {
      const info = await stat(target);
      return info.isFile() ? [target] : [];
    } catch {
      return [];
    }
  }

  try {
    const entries = await readdir(dataDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && /^opencode(?:-[A-Za-z0-9_.-]+)?\.db$/u.test(entry.name))
      .map((entry) => join(dataDir, entry.name))
      .sort((left, right) => {
        const leftCanonical = basename(left).toLowerCase() === "opencode.db" ? 0 : 1;
        const rightCanonical = basename(right).toLowerCase() === "opencode.db" ? 0 : 1;
        if (leftCanonical !== rightCanonical) return leftCanonical - rightCanonical;
        return left.localeCompare(right);
      });
  } catch {
    return [];
  }
}

async function readCredentialDatabaseGoKey(env: NodeJS.ProcessEnv, profile?: string): Promise<string | undefined> {
  const paths = await listOpenCodeDatabasePaths(env);
  for (const dbPath of paths) {
    if (profile && !await isManagedAuthFile(profile, dbPath)) continue;
    const tableCheck = await querySqliteReadOnly(
      dbPath,
      "SELECT name FROM sqlite_master WHERE type='table' AND name='credential' LIMIT 1",
    );
    if (tableCheck.status !== "ok" || tableCheck.rows.length === 0) continue;

    const query = await querySqliteReadOnly(
      dbPath,
      `SELECT value FROM credential WHERE integration_id = '${OPENCODE_GO_INTEGRATION_ID}' AND active = 1 ORDER BY time_created DESC LIMIT 8`,
    );
    if (query.status !== "ok") continue;
    for (const row of query.rows) {
      if (typeof row.value !== "string") continue;
      try {
        const key = extractCredentialKey(JSON.parse(row.value));
        if (key) return key;
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

/** The CLI also supports other providers in auth.json. Only Go keys qualify for quota requests. */
export async function hasOpenCodeCredentials(
  env: NodeJS.ProcessEnv,
  authFiles: readonly string[],
  profile?: string,
): Promise<boolean> {
  if (profile) env = { XDG_DATA_HOME: profile };
  if (readInlineGoKey(env) || nonEmptyString(env[OPENCODE_API_KEY_ENV])) return true;
  for (const path of authFiles) {
    const auth = await readAuthFile(path, profile);
    if (!auth) continue;
    for (const [id, entry] of Object.entries(auth)) {
      if (extractCredentialKey(entry)) return true;
      if (id !== OPENCODE_GO_INTEGRATION_ID && isRecord(entry) && entry.type === "oauth" &&
          (nonEmptyString(entry.access) || nonEmptyString(entry.refresh))) return true;
    }
  }
  return Boolean(await readCredentialDatabaseGoKey(env, profile));
}

/**
 * Resolves the OpenCode Go API key from local OpenCode storage and environment:
 * 1. `OPENCODE_AUTH_CONTENT` inline JSON
 * 2. `${XDG_DATA_HOME || ~/.local/share}/opencode/auth.json`
 * 3. OpenCode v2 SQLite `credential` table (`opencode.db`)
 * 4. `OPENCODE_API_KEY` environment variable
 */
export async function resolveOpenCodeGoApiKey(
  env: NodeJS.ProcessEnv = process.env,
  profile?: string,
): Promise<OpenCodeGoApiKeyResolution> {
  if (profile) env = { XDG_DATA_HOME: profile };
  // Only a usable Go key overrides the next source, including for inline JSON.
  const inline = readInlineGoKey(env);
  if (inline) {
    return { status: "found", key: inline, tier: "opencode-auth-content" };
  }

  const authFile = await readAuthFile(join(resolveOpenCodeDataDirectory(env), AUTH_FILE_NAME), profile);
  const fromAuthFile = extractCredentialKey(authFile?.[OPENCODE_GO_INTEGRATION_ID]);
  if (fromAuthFile) {
    return { status: "found", key: fromAuthFile, tier: "opencode-auth-file" };
  }

  const fromDatabase = await readCredentialDatabaseGoKey(env, profile);
  if (fromDatabase) {
    return { status: "found", key: fromDatabase, tier: "opencode-credential-database" };
  }

  const fromEnv = nonEmptyString(env[OPENCODE_API_KEY_ENV]);
  if (fromEnv) {
    return { status: "found", key: fromEnv, tier: "environment" };
  }

  return { status: "missing" };
}

function parsePercentMeter(
  meter: unknown,
  descriptor: {
    id: string;
    label: string;
    labelEn: string;
    detailLabel: string;
    detailLabelEn: string;
    group: string;
  },
): QuotaWindow | undefined {
  if (!isRecord(meter) || typeof meter.percent !== "number" || !Number.isFinite(meter.percent)) {
    return undefined;
  }
  const resetsAt = normalizeIsoTimestamp(meter.resetsAt ?? meter.resets_at);
  return {
    id: descriptor.id,
    label: descriptor.label,
    labelEn: descriptor.labelEn,
    detailLabel: descriptor.detailLabel,
    detailLabelEn: descriptor.detailLabelEn,
    usedPercent: clampPercent(meter.percent),
    ...(resetsAt ? { resetsAt } : {}),
    group: descriptor.group,
  };
}

/**
 * Parses OpenCode Go `/inference/go/v1/usage` JSON body into normalized `QuotaWindow[]`
 * (rolling 5h, weekly, and optional monthly).
 */
export function parseOpenCodeGoUsageApiPayload(text: string): QuotaWindow[] | null {
  if (!text || text.length > MAX_PAYLOAD_CHARS) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(payload) || !isRecord(payload.usage)) return null;

  const rolling = parsePercentMeter(payload.usage.rolling, {
    id: "5h",
    label: "5h",
    labelEn: "5h",
    detailLabel: "5 小时窗口",
    detailLabelEn: "5-hour window",
    group: "primary",
  });
  const weekly = parsePercentMeter(payload.usage.weekly, {
    id: "weekly",
    label: "周",
    labelEn: "7d",
    detailLabel: "每周窗口",
    detailLabelEn: "Weekly window",
    group: "secondary",
  });
  if (!rolling || !weekly) return null;

  const monthly = parsePercentMeter(payload.usage.monthly, {
    id: "monthly",
    label: "月",
    labelEn: "30d",
    detailLabel: "每月窗口",
    detailLabelEn: "Monthly window",
    group: "monthly",
  });

  return monthly ? [rolling, weekly, monthly] : [rolling, weekly];
}

function readOpenCodeErrorType(body: string): string | undefined {
  if (!body || body.length > MAX_ERROR_BODY_CHARS) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    if (!isRecord(parsed) || !isRecord(parsed.error)) return undefined;
    return nonEmptyString(parsed.error.type);
  } catch {
    return undefined;
  }
}

export function createOpenCodeRateLimitProvider(
  options: OpenCodeProviderOptions = {},
): RateLimitProvider {
  const endpoint = options.endpoint ?? OPENCODE_GO_USAGE_API_URL;
  const timeoutMs = options.timeoutMs ?? API_TIMEOUT_MS;
  const now = options.now ?? (() => new Date());

  return {
    id: "opencode",
    async fetch(fetchOptions?: RateLimitFetchOptions): Promise<ProviderQuotaSnapshot> {
      const updatedAt = now().toISOString();
      fetchOptions?.signal?.throwIfAborted();
      const accountId = fetchOptions?.accountId;
      const resolvedEnv = options.env ? await options.env(accountId) : process.env;
      const profile = accountId && accountId !== SYSTEM_ACCOUNT_ID ? resolvedEnv.XDG_DATA_HOME : undefined;
      fetchOptions?.signal?.throwIfAborted();

      const keyResolution = options.resolveApiKey
        ? await options.resolveApiKey()
        : await resolveOpenCodeGoApiKey(resolvedEnv, profile);

      if (keyResolution.status !== "found") {
        return {
          provider: "opencode",
          status: "unauthenticated",
          windows: [],
          updatedAt,
          error: "未检测到 OpenCode Go API Key，请运行 /connect 或配置 OPENCODE_API_KEY",
        };
      }

      try {
        const response = await rateLimitFetch(endpoint, {
          method: "GET",
          credentials: "omit",
          redirect: "manual",
          headers: {
            Authorization: `Bearer ${keyResolution.key}`,
            Accept: "application/json",
          },
          signal: fetchOptions?.signal,
          timeoutMs,
          env: options.fetchFn ? undefined : resolvedEnv,
          fetchFn: options.fetchFn,
        });

        const body = await response.text().catch(() => "");
        if (!response.ok) {
          const errorType = readOpenCodeErrorType(body);
          if (errorType === "EntitlementError") {
            return {
              provider: "opencode",
              status: "unavailable",
              windows: [],
              updatedAt,
              error: "当前 OpenCode 账号未订阅 OpenCode Go",
            };
          }
          if (errorType === "AuthError" || response.status === 401) {
            return {
              provider: "opencode",
              status: "unauthenticated",
              windows: [],
              updatedAt,
              error: "OpenCode Go API Key 无效或已过期，请运行 /connect 或更新 OPENCODE_API_KEY",
            };
          }
          if (response.status === 429) {
            return {
              provider: "opencode",
              status: "error",
              windows: [],
              updatedAt,
              error: "OpenCode 额度请求过于频繁 (HTTP 429)",
            };
          }
          return {
            provider: "opencode",
            status: "error",
            windows: [],
            updatedAt,
            error: `OpenCode Go 额度查询失败 (HTTP ${response.status})`,
          };
        }

        const windows = parseOpenCodeGoUsageApiPayload(body);
        if (!windows) {
          if (response.headers.get("content-type")?.includes("text/html")) {
            return {
              provider: "opencode",
              status: "unauthenticated",
              windows: [],
              updatedAt,
              error: "OpenCode Go 登录已失效，请重新运行 /connect",
            };
          }
          return {
            provider: "opencode",
            status: "error",
            windows: [],
            updatedAt,
            error: "无法解析 OpenCode Go 额度响应",
          };
        }

        return {
          provider: "opencode",
          plan: "Go",
          status: "ok",
          windows,
          updatedAt,
        };
      } catch (error) {
        return {
          provider: "opencode",
          status: "error",
          windows: [],
          updatedAt,
          error: describeNetworkError(error, "OpenCode Go 额度请求失败"),
        };
      }
    },
  };
}
