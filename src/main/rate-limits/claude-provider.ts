import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { promisify } from "node:util";
import { SYSTEM_ACCOUNT_ID } from "../../shared/provider-accounts";
import {
  clampPercent,
  type ProviderQuotaSnapshot,
  type QuotaWindow,
} from "../../shared/rate-limits";
import { isManagedAuthFile } from "../provider-accounts/profile-paths";
import { desktopUserHome } from "../desktop-lifecycle";
import {
  describeNetworkError,
  rateLimitFetch,
  resolveProxyForUrl,
} from "./http-fetch";
import type { RateLimitFetchOptions, RateLimitProvider } from "./types";
import { isRecord, nonEmptyString, normalizeIsoTimestamp } from "./utils";

const execFileAsync = promisify(execFile);

export const CLAUDE_USAGE_ENDPOINT = "https://api.anthropic.com/api/oauth/usage";
export const CLAUDE_OAUTH_BETA_HEADER = "oauth-2025-04-20";
export const CLAUDE_USER_AGENT = "ELO";
const DEFAULT_TIMEOUT_MS = 10_000;
const KEYCHAIN_TIMEOUT_MS = 2_500;
const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";

export { resolveProxyForUrl };

export interface ClaudeOAuthCredentials {
  accessToken: string;
  subscriptionType?: string;
  rateLimitTier?: string;
}

export interface ClaudeProviderOptions {
  readCredentials?: () => Promise<ClaudeOAuthCredentials | undefined>;
  /** Limit built-in credential discovery to the local profile file. */
  disableKeychain?: boolean;
  fetchFn?: typeof fetch;
  endpoint?: string;
  timeoutMs?: number;
  now?: () => Date;
  claudeHome?: string;
  env?: (accountId?: string) => Promise<NodeJS.ProcessEnv> | NodeJS.ProcessEnv;
}

interface WindowDescriptor {
  id: string;
  label: string;
  labelEn: string;
  detailLabel: string;
  detailLabelEn: string;
  group: string;
}

const KNOWN_WINDOWS: ReadonlyArray<readonly [string, WindowDescriptor]> = [
  [
    "five_hour",
    {
      id: "5h",
      label: "5h",
      labelEn: "5h",
      detailLabel: "5 小时窗口",
      detailLabelEn: "5-hour window",
      group: "primary",
    },
  ],
  [
    "seven_day",
    {
      id: "weekly",
      label: "周",
      labelEn: "7d",
      detailLabel: "每周窗口",
      detailLabelEn: "Weekly window",
      group: "secondary",
    },
  ],
  [
    "seven_day_sonnet",
    {
      id: "weekly-sonnet",
      label: "Sonnet 周",
      labelEn: "Sonnet 7d",
      detailLabel: "Sonnet · 每周",
      detailLabelEn: "Sonnet · Weekly",
      group: "model",
    },
  ],
  [
    "seven_day_opus",
    {
      id: "weekly-opus",
      label: "Opus 周",
      labelEn: "Opus 7d",
      detailLabel: "Opus · 每周",
      detailLabelEn: "Opus · Weekly",
      group: "model",
    },
  ],
  [
    "seven_day_oauth_apps",
    {
      id: "weekly-oauth-apps",
      label: "OAuth 周",
      labelEn: "OAuth 7d",
      detailLabel: "OAuth 应用 · 每周",
      detailLabelEn: "OAuth Apps · Weekly",
      group: "model",
    },
  ],
  [
    "seven_day_cowork",
    {
      id: "weekly-cowork",
      label: "Cowork 周",
      labelEn: "Cowork 7d",
      detailLabel: "Cowork · 每周",
      detailLabelEn: "Cowork · Weekly",
      group: "model",
    },
  ],
];

const KNOWN_WINDOW_MAP = new Map<string, WindowDescriptor>(KNOWN_WINDOWS);
const FABLE_WEEKLY_KEYS = new Set(["fable_weekly", "fable_seven_day", "seven_day_fable"]);
const SKIP_DYNAMIC_KEYS = new Set(["extra_usage", "spend", "limits", ...FABLE_WEEKLY_KEYS]);

function maybeDecodeHexJson(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) return trimmed;
  if (trimmed.length >= 2 && trimmed.length % 2 === 0 && /^[0-9a-fA-F]+$/u.test(trimmed)) {
    const decoded = Buffer.from(trimmed, "hex").toString("utf8").trim();
    if (decoded.startsWith("{")) return decoded;
  }
  return trimmed;
}

/**
 * Pure parser for Claude Code OAuth credentials JSON (from macOS Keychain or ~/.claude/.credentials.json).
 */
export function parseClaudeCredentials(raw: string): ClaudeOAuthCredentials | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(maybeDecodeHexJson(raw));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;

  const oauth = isRecord(parsed.claudeAiOauth) ? parsed.claudeAiOauth : parsed;
  const accessToken =
    nonEmptyString(oauth.accessToken) ??
    nonEmptyString(oauth.access_token) ??
    nonEmptyString(oauth.oauthToken);
  if (!accessToken) return undefined;

  const subscriptionType =
    nonEmptyString(oauth.subscriptionType) ??
    nonEmptyString(oauth.subscription_type) ??
    nonEmptyString(parsed.subscriptionType);
  const rateLimitTier =
    nonEmptyString(oauth.rateLimitTier) ??
    nonEmptyString(oauth.rate_limit_tier) ??
    nonEmptyString(parsed.rateLimitTier);

  return {
    accessToken,
    ...(subscriptionType ? { subscriptionType } : {}),
    ...(rateLimitTier ? { rateLimitTier } : {}),
  };
}

function formatPlanName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (lower.includes("enterprise")) return "Enterprise";
  if (lower.includes("team")) return "Team";
  if (lower.includes("max")) return "Max";
  if (lower.includes("pro")) return "Pro";
  if (lower.includes("free")) return "Free";

  const cleaned = raw.replace(/^default_claude_/iu, "").replace(/[_-]+/gu, " ").trim();
  if (!cleaned || cleaned.toLowerCase() === "ai") return undefined;
  return cleaned.replace(/\b[a-z]/gu, (ch) => ch.toUpperCase());
}

/** Derives a human-readable Claude subscription/plan label from local credentials or API response. */
export function deriveClaudePlan(
  credentials?: ClaudeOAuthCredentials,
  response?: unknown,
): string | undefined {
  const candidates: Array<string | undefined> = [credentials?.subscriptionType];
  if (isRecord(response)) {
    candidates.push(
      nonEmptyString(response.plan),
      nonEmptyString(response.subscription_type),
      nonEmptyString(response.subscriptionType),
      nonEmptyString(response.rate_limit_tier),
      nonEmptyString(response.rateLimitTier),
    );
  }
  candidates.push(credentials?.rateLimitTier);

  for (const candidate of candidates) {
    const formatted = formatPlanName(candidate);
    if (formatted) return formatted;
  }
  return undefined;
}

function buildDynamicWindowDescriptor(key: string): WindowDescriptor {
  const id = key.replace(/_/gu, "-").toLowerCase();
  if (key.startsWith("seven_day_")) {
    const suffix = key
      .slice("seven_day_".length)
      .replace(/_/gu, " ")
      .replace(/\b[a-z]/gu, (ch) => ch.toUpperCase());
    return {
      id: `weekly-${key.slice("seven_day_".length).replace(/_/gu, "-")}`,
      label: `${suffix} 周`,
      labelEn: `${suffix} 7d`,
      detailLabel: `${suffix} · 每周`,
      detailLabelEn: `${suffix} · Weekly`,
      group: "model",
    };
  }
  if (key.startsWith("five_hour_")) {
    const suffix = key
      .slice("five_hour_".length)
      .replace(/_/gu, " ")
      .replace(/\b[a-z]/gu, (ch) => ch.toUpperCase());
    return {
      id: `5h-${key.slice("five_hour_".length).replace(/_/gu, "-")}`,
      label: `${suffix} 5h`,
      labelEn: `${suffix} 5h`,
      detailLabel: `${suffix} · 5 小时`,
      detailLabelEn: `${suffix} · 5h`,
      group: "model",
    };
  }
  const title = key.replace(/_/gu, " ").replace(/\b[a-z]/gu, (ch) => ch.toUpperCase());
  return {
    id,
    label: title,
    labelEn: title,
    detailLabel: title,
    detailLabelEn: title,
    group: "model",
  };
}

function readWindowUtilization(value: Record<string, unknown>): number | undefined {
  if (typeof value.utilization === "number" && Number.isFinite(value.utilization)) {
    return value.utilization;
  }
  if (typeof value.used_percentage === "number" && Number.isFinite(value.used_percentage)) {
    return value.used_percentage;
  }
  return undefined;
}

function parseStandardWindow(key: string, value: unknown): QuotaWindow | undefined {
  if (!isRecord(value)) return undefined;
  const utilization = readWindowUtilization(value);
  if (utilization === undefined) return undefined;

  const descriptor = KNOWN_WINDOW_MAP.get(key) ?? buildDynamicWindowDescriptor(key);
  const resetsAt = normalizeIsoTimestamp(value.resets_at ?? value.resetsAt);

  return {
    id: descriptor.id,
    label: descriptor.label,
    labelEn: descriptor.labelEn,
    detailLabel: descriptor.detailLabel,
    detailLabelEn: descriptor.detailLabelEn,
    usedPercent: clampPercent(utilization),
    ...(resetsAt ? { resetsAt } : {}),
    group: descriptor.group,
  };
}

function parseFableWeeklyWindow(payload: Record<string, unknown>): QuotaWindow | undefined {
  const limits = Array.isArray(payload.limits) ? payload.limits : [];
  for (const rawLimit of limits) {
    if (!isRecord(rawLimit)) continue;
    if (rawLimit.kind !== "weekly_scoped") continue;
    if (typeof rawLimit.percent !== "number" || !Number.isFinite(rawLimit.percent)) continue;
    const scope = isRecord(rawLimit.scope) ? rawLimit.scope : undefined;
    const model = scope && isRecord(scope.model) ? scope.model : undefined;
    const displayName = nonEmptyString(model?.display_name)?.toLowerCase();
    if (displayName === "fable") {
      const resetsAt = normalizeIsoTimestamp(rawLimit.resets_at ?? rawLimit.resetsAt);
      return {
        id: "weekly-fable",
        label: "Fable 周",
        labelEn: "Fable 7d",
        detailLabel: "Fable · 每周",
        detailLabelEn: "Fable · Weekly",
        usedPercent: clampPercent(rawLimit.percent),
        ...(resetsAt ? { resetsAt } : {}),
        group: "model",
      };
    }
  }

  for (const key of FABLE_WEEKLY_KEYS) {
    const candidate = payload[key];
    if (!isRecord(candidate)) continue;
    const utilization = readWindowUtilization(candidate);
    if (utilization === undefined) continue;
    const resetsAt = normalizeIsoTimestamp(candidate.resets_at ?? candidate.resetsAt);
    return {
      id: "weekly-fable",
      label: "Fable 周",
      labelEn: "Fable 7d",
      detailLabel: "Fable · 每周",
      detailLabelEn: "Fable · Weekly",
      usedPercent: clampPercent(utilization),
      ...(resetsAt ? { resetsAt } : {}),
      group: "model",
    };
  }
  return undefined;
}

function moneyToMajor(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (!isRecord(value)) return undefined;
  const amountMinor = value.amount_minor;
  if (typeof amountMinor !== "number" || !Number.isFinite(amountMinor)) return undefined;
  const exponent = typeof value.exponent === "number" ? value.exponent : 2;
  if (!Number.isInteger(exponent) || exponent < 0 || exponent > 6) return undefined;
  return amountMinor / 10 ** exponent;
}

function parseSpendPercent(spend: unknown): {
  percent?: number;
  enabled: boolean;
  resetsAt?: string;
} | undefined {
  if (!isRecord(spend)) return undefined;
  const used = moneyToMajor(spend.used);
  const cap = isRecord(spend.cap) ? spend.cap : undefined;
  const limit = moneyToMajor(spend.limit) ?? moneyToMajor(cap?.money);
  const percent =
    typeof spend.percent === "number" && Number.isFinite(spend.percent)
      ? spend.percent
      : limit !== undefined && limit > 0 && used !== undefined
        ? (used / limit) * 100
        : undefined;
  if (percent === undefined) return undefined;
  return {
    percent,
    enabled: spend.enabled === true,
    resetsAt: normalizeIsoTimestamp(spend.resets_at ?? spend.resetsAt),
  };
}

function parseExtraUsageWindow(
  value: unknown,
  asMonthlySpendCap: boolean,
): QuotaWindow | undefined {
  if (!isRecord(value)) return undefined;
  if (value.is_enabled === false || value.isEnabled === false) {
    return undefined;
  }

  let percent: number | undefined;
  if (
    typeof value.monthly_limit === "number" &&
    value.monthly_limit > 0 &&
    typeof value.used_credits === "number" &&
    Number.isFinite(value.used_credits)
  ) {
    percent = (value.used_credits / value.monthly_limit) * 100;
  } else if (typeof value.utilization === "number" && Number.isFinite(value.utilization)) {
    percent = value.utilization;
  }
  if (percent === undefined) return undefined;

  const resetsAt = normalizeIsoTimestamp(value.resets_at ?? value.resetsAt);
  if (asMonthlySpendCap) {
    return {
      id: "monthly",
      label: "月",
      labelEn: "30d",
      detailLabel: "每月消费上限",
      detailLabelEn: "Monthly spend limit",
      usedPercent: clampPercent(percent),
      ...(resetsAt ? { resetsAt } : {}),
      group: "monthly",
    };
  }
  return {
    id: "extra-usage",
    label: "额外",
    labelEn: "Extra",
    detailLabel: "额外用量",
    detailLabelEn: "Extra usage",
    usedPercent: clampPercent(percent),
    ...(resetsAt ? { resetsAt } : {}),
    group: "extra",
  };
}

/**
 * Pure parser converting Anthropic's `/api/oauth/usage` JSON payload into normalized `QuotaWindow[]`.
 * Supports standard `five_hour`/`seven_day`, model-scoped windows, `fable_weekly`/`limits[]`,
 * Enterprise monthly `spend`, and `extra_usage`.
 */
export function parseClaudeUsageResponse(payload: unknown): QuotaWindow[] {
  if (!isRecord(payload)) return [];

  const windows: QuotaWindow[] = [];
  const seenKeys = new Set<string>();

  for (const [key] of KNOWN_WINDOWS) {
    seenKeys.add(key);
    const parsed = parseStandardWindow(key, payload[key]);
    if (parsed) windows.push(parsed);
  }

  const fableWeekly = parseFableWeeklyWindow(payload);
  if (fableWeekly) windows.push(fableWeekly);

  for (const [key, value] of Object.entries(payload)) {
    if (seenKeys.has(key) || SKIP_DYNAMIC_KEYS.has(key)) continue;
    const parsed = parseStandardWindow(key, value);
    if (parsed) windows.push(parsed);
  }

  const hasPlanWindows = windows.some((w) => w.id === "5h" || w.id === "weekly");
  const spendInfo = parseSpendPercent(payload.spend);

  if (!hasPlanWindows && spendInfo?.percent !== undefined) {
    windows.push({
      id: "monthly",
      label: "月",
      labelEn: "30d",
      detailLabel: "每月消费上限",
      detailLabelEn: "Monthly spend limit",
      usedPercent: clampPercent(spendInfo.percent),
      ...(spendInfo.resetsAt ? { resetsAt: spendInfo.resetsAt } : {}),
      group: "monthly",
    });
  } else if (hasPlanWindows && spendInfo?.enabled && spendInfo.percent !== undefined && !payload.extra_usage) {
    windows.push({
      id: "extra-usage",
      label: "额外",
      labelEn: "Extra",
      detailLabel: "额外用量",
      detailLabelEn: "Extra usage",
      usedPercent: clampPercent(spendInfo.percent),
      ...(spendInfo.resetsAt ? { resetsAt: spendInfo.resetsAt } : {}),
      group: "extra",
    });
  } else {
    const extra = parseExtraUsageWindow(payload.extra_usage, !hasPlanWindows);
    if (extra) windows.push(extra);
  }

  return windows;
}

async function readKeychainCredentials(service = CLAUDE_KEYCHAIN_SERVICE): Promise<ClaudeOAuthCredentials | undefined> {
  if (process.platform !== "darwin") return undefined;
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/security",
      ["find-generic-password", "-s", service, "-w"],
      { timeout: KEYCHAIN_TIMEOUT_MS, encoding: "utf8", maxBuffer: 256 * 1024 },
    );
    return parseClaudeCredentials(stdout);
  } catch {
    return undefined;
  }
}

async function readCredentialsFile(claudeHome: string, managed: boolean): Promise<ClaudeOAuthCredentials | undefined> {
  const credentialsPath = join(claudeHome, ".credentials.json");
  if (managed && !await isManagedAuthFile(claudeHome, credentialsPath)) return undefined;
  try {
    const raw = await readFile(credentialsPath, "utf8");
    return parseClaudeCredentials(raw);
  } catch {
    return undefined;
  }
}

/**
 * Matches Claude Code CLI's macOS Keychain service derivation:
 * - Honors `CLAUDE_SECURESTORAGE_CONFIG_DIR` when defined, else `claudeHome` / `CLAUDE_CONFIG_DIR`.
 * - Any non-empty configured value hashes the raw NFC-normalized string (preserving trailing
 *   slashes and even when equal to `$HOME/.claude`), appending `-<first 8 hex chars of sha256>`.
 * - When unset (or explicitly empty `CLAUDE_SECURESTORAGE_CONFIG_DIR`), uses the unsuffixed service.
 */
export function deriveClaudeKeychainService(
  env: NodeJS.ProcessEnv = process.env,
  claudeHome?: string,
): string {
  const secureStorageDir = env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  if (secureStorageDir !== undefined) {
    if (!secureStorageDir) return CLAUDE_KEYCHAIN_SERVICE;
    const suffix = createHash("sha256").update(secureStorageDir.normalize("NFC")).digest("hex").slice(0, 8);
    return `${CLAUDE_KEYCHAIN_SERVICE}-${suffix}`;
  }
  const configuredDir = claudeHome ?? env.CLAUDE_CONFIG_DIR;
  if (!configuredDir) return CLAUDE_KEYCHAIN_SERVICE;
  const suffix = createHash("sha256").update(configuredDir.normalize("NFC")).digest("hex").slice(0, 8);
  return `${CLAUDE_KEYCHAIN_SERVICE}-${suffix}`;
}

export function resolveClaudeCredentialsLocation(
  env: NodeJS.ProcessEnv,
  claudeHome?: string,
  platform = process.platform,
  processHome = homedir(),
): { directory: string; useKeychain: boolean } {
  const paths = platform === "win32" ? win32 : posix;
  const defaultHome = paths.resolve(processHome);
  const effectiveHome = paths.resolve(desktopUserHome(env, platform, processHome));
  const configuredDir = claudeHome || env.CLAUDE_CONFIG_DIR;
  // Claude Code uses .claude under the user's home even on Windows.
  return {
    directory: configuredDir || paths.join(effectiveHome, ".claude"),
    useKeychain: platform === "darwin" && (Boolean(configuredDir) || effectiveHome === defaultHome),
  };
}

async function readDefaultClaudeCredentials(
  resolvedEnv: NodeJS.ProcessEnv,
  { claudeHome, env, disableKeychain }: ClaudeProviderOptions,
  accountId?: string,
): Promise<ClaudeOAuthCredentials | undefined> {
  const managed = !!accountId && accountId !== SYSTEM_ACCOUNT_ID;
  if (disableKeychain) {
    const home = resolvedEnv.HOME?.trim();
    const directory = claudeHome || resolvedEnv.CLAUDE_CONFIG_DIR || (home && join(home, ".claude"));
    return directory ? readCredentialsFile(directory, managed) : undefined;
  }

  const envOAuthToken = resolvedEnv.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  if (envOAuthToken && (!claudeHome || env)) {
    return { accessToken: envOAuthToken };
  }

  const location = resolveClaudeCredentialsLocation(resolvedEnv, claudeHome);
  if (location.useKeychain) {
    const service = deriveClaudeKeychainService(resolvedEnv, claudeHome);
    const fromKeychain = await readKeychainCredentials(service);
    if (fromKeychain) return fromKeychain;
  }
  return readCredentialsFile(location.directory, managed);
}

export function createClaudeRateLimitProvider(
  options: ClaudeProviderOptions = {},
): RateLimitProvider {
  const endpoint = options.endpoint ?? CLAUDE_USAGE_ENDPOINT;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? (() => new Date());

  return {
    id: "claude",
    async fetch(fetchOptions?: RateLimitFetchOptions): Promise<ProviderQuotaSnapshot> {
      const updatedAt = now().toISOString();
      fetchOptions?.signal?.throwIfAborted();
      const resolvedEnv = options.env ? await options.env(fetchOptions?.accountId) : process.env;
      fetchOptions?.signal?.throwIfAborted();
      let credentials: ClaudeOAuthCredentials | undefined;
      try {
        credentials = await (options.readCredentials
          ? options.readCredentials() : readDefaultClaudeCredentials(resolvedEnv, options, fetchOptions?.accountId));
      } catch {
        credentials = undefined;
      }

      if (!credentials?.accessToken) {
        return {
          provider: "claude",
          status: "unauthenticated",
          windows: [],
          updatedAt,
          error: "未检测到 Claude Code 登录凭证",
        };
      }

      const plan = deriveClaudePlan(credentials);
      const requestHeaders: Record<string, string> = {
        Authorization: `Bearer ${credentials.accessToken}`,
        "anthropic-beta": CLAUDE_OAUTH_BETA_HEADER,
        "User-Agent": CLAUDE_USER_AGENT,
        Accept: "application/json",
      };
      try {
        const response = await rateLimitFetch(endpoint, {
          method: "GET",
          headers: requestHeaders,
          credentials: "omit",
          redirect: "manual",
          signal: fetchOptions?.signal,
          timeoutMs,
          env: options.fetchFn ? undefined : resolvedEnv,
          fetchFn: options.fetchFn,
        });

        if (response.status === 401 || response.status === 403) {
          return {
            provider: "claude",
            ...(plan ? { plan } : {}),
            status: "unauthenticated",
            windows: [],
            updatedAt,
            error: "Claude 登录已失效，请重新登录",
          };
        }

        if (response.status === 429) {
          return {
            provider: "claude",
            ...(plan ? { plan } : {}),
            status: "error",
            windows: [],
            updatedAt,
            error: "请求过于频繁 (HTTP 429)",
          };
        }

        if (!response.ok) {
          return {
            provider: "claude",
            ...(plan ? { plan } : {}),
            status: "error",
            windows: [],
            updatedAt,
            error: `查询失败 (HTTP ${response.status})`,
          };
        }

        const payload: unknown = await response.json();
        const windows = parseClaudeUsageResponse(payload);
        const resolvedPlan = deriveClaudePlan(credentials, payload);

        if (windows.length === 0) {
          return {
            provider: "claude",
            ...(resolvedPlan ? { plan: resolvedPlan } : {}),
            status: "unavailable",
            windows: [],
            updatedAt,
            error: "未返回可用的 Claude 额度窗口",
          };
        }

        return {
          provider: "claude",
          ...(resolvedPlan ? { plan: resolvedPlan } : {}),
          status: "ok",
          windows,
          updatedAt,
        };
      } catch (error) {
        return {
          provider: "claude",
          ...(plan ? { plan } : {}),
          status: "error",
          windows: [],
          updatedAt,
          error: describeNetworkError(error),
        };
      }
    },
  };
}
