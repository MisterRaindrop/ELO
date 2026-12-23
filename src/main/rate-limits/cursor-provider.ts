import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, posix, win32 } from "node:path";
import { promisify } from "node:util";
import {
  clampPercent,
  type ProviderQuotaSnapshot,
  type QuotaWindow,
} from "../../shared/rate-limits";
import { desktopConfigDirectories, desktopUserHome } from "../desktop-lifecycle";
import { isManagedAuthFile } from "../provider-accounts/profile-paths";
import { rateLimitFetch } from "./http-fetch";
import { querySqliteReadOnly } from "./sqlite-readonly";
import type { RateLimitFetchOptions, RateLimitProvider } from "./types";
import { isRecord, nonEmptyString, normalizeIsoTimestamp, parseTimestampMs } from "./utils";

const execFileAsync = promisify(execFile);

export const CURSOR_CURRENT_PERIOD_USAGE_URL = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage";

const CURSOR_KEYCHAIN_SERVICE = "cursor-access-token";
const CURSOR_KEYCHAIN_ACCOUNT = "cursor-user";
const KEYCHAIN_TIMEOUT_MS = 2_500;
const API_TIMEOUT_MS = 10_000;
const MONTHLY_WINDOW_MINUTES = 43_200;
// Shorter than any monthly billing cycle (28-31 days), e.g. a weekly Premium seat.
const SUB_MONTHLY_PERIOD_MINUTES = 27 * 24 * 60;

export type CursorAuthSource = "keychain" | "cli" | "desktop";

export interface CursorSessionToken {
  raw: string;
  subject: string;
  expiresAtMs: number | null;
}

export interface CursorAuthSession {
  token: CursorSessionToken;
  source: CursorAuthSource;
  membershipType?: string;
}

export type CursorAuthReadResult =
  | { status: "missing" }
  | { status: "error"; error: string }
  | { status: "ok"; session: CursorAuthSession };

export interface CursorWindowRaw {
  usedPercent?: number;
  used_percent?: number;
  remainingPercent?: number;
  remaining_percent?: number;
  resetsAt?: string | number;
  resets_at?: string | number;
}

export interface CursorRawQuota {
  plan?: string;
  monthly?: CursorWindowRaw;
  weekly?: CursorWindowRaw;
  primary?: CursorWindowRaw;
  secondary?: CursorWindowRaw;
  windows?: QuotaWindow[];
}

export interface CursorProviderOptions {
  /** Optional pluggable read-only quota adapter for custom/test injection. */
  readQuota?: (options?: RateLimitFetchOptions) => Promise<CursorRawQuota | undefined>;
  /** Injectable local auth session reader for deterministic unit tests. */
  readAuthSession?: () => Promise<CursorAuthReadResult>;
  /** Limit built-in credential discovery to Cursor Desktop databases under HOME. */
  disableKeychain?: boolean;
  /** Injectable fetch function for deterministic unit tests. */
  fetchFn?: typeof fetch;
  /** Legacy installation detector (used only when explicitly passed without auth/fetch). */
  detectInstalled?: () => Promise<boolean>;
  cursorHome?: string;
  env?: () => Promise<NodeJS.ProcessEnv> | NodeJS.ProcessEnv;
  now?: () => Date;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** Parses Cursor dashboard timestamps (epoch seconds, epoch ms, numeric strings, or ISO strings). */
export function parseCursorTimestampMs(value: unknown): number | null {
  return parseTimestampMs(value);
}

function extractUsedPercent(raw: unknown): number | undefined {
  if (!isRecord(raw)) return undefined;
  const used = raw.usedPercent ?? raw.used_percent;
  if (typeof used === "number" && Number.isFinite(used)) return clampPercent(used);
  const remaining = raw.remainingPercent ?? raw.remaining_percent;
  if (typeof remaining === "number" && Number.isFinite(remaining)) {
    return clampPercent(100 - remaining);
  }
  return undefined;
}

/** Decodes a Cursor WorkOS JWT token into `{ raw, subject, expiresAtMs }`. */
export function parseCursorSessionToken(raw: string): CursorSessionToken | null {
  const trimmed = raw.trim().replace(/^"|"$/gu, "").trim();
  if (!trimmed) return null;
  const parts = trimmed.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/gu, "+").replace(/_/gu, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const parsed: unknown = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    if (!isRecord(parsed)) return null;
    const subject = nonEmptyString(parsed.sub);
    if (!subject) return null;
    const exp = parsed.exp;
    return {
      raw: trimmed,
      subject,
      expiresAtMs: typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : null,
    };
  } catch {
    return null;
  }
}

export function isCursorSessionTokenExpired(
  token: CursorSessionToken,
  nowMs: number = Date.now(),
): boolean {
  return token.expiresAtMs !== null && token.expiresAtMs <= nowMs;
}

/** Formats a Cursor membershipType string into a clean plan label. */
export function formatCursorPlan(raw: unknown): string | undefined {
  const text = nonEmptyString(raw);
  if (!text) return undefined;
  const lower = text.toLowerCase().replace(/^unified_/u, "");
  if (lower === "pro") return "Pro";
  if (lower === "pro_plus" || lower === "pro+") return "Pro+";
  if (lower === "ultra") return "Ultra";
  if (lower === "business") return "Business";
  if (lower === "team") return "Team";
  if (lower === "enterprise") return "Enterprise";
  if (lower === "free" || lower === "hobby") return "Free";
  return lower.replace(/[_-]+/gu, " ").replace(/\b[a-z]/gu, (ch) => ch.toUpperCase());
}

export function resolveCursorAuthPaths(env: NodeJS.ProcessEnv, platform = process.platform): {
  cliRoots: string[]; desktopDbPaths: string[];
} {
  const paths = platform === "win32" ? win32 : posix;
  const home = desktopUserHome(env, platform);
  const config = desktopConfigDirectories(env, platform);
  const legacyCli = paths.join(home, ".cursor");
  return {
    cliRoots: platform === "darwin" ? [legacyCli] : [...config.map((dir) => paths.join(dir, "cursor")), legacyCli],
    desktopDbPaths: config.map((dir) => paths.join(dir, "Cursor", "User", "globalStorage", "state.vscdb")),
  };
}

async function readCursorKeychainToken(): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/security",
      ["find-generic-password", "-s", CURSOR_KEYCHAIN_SERVICE, "-a", CURSOR_KEYCHAIN_ACCOUNT, "-w"],
      { timeout: KEYCHAIN_TIMEOUT_MS, encoding: "utf8", maxBuffer: 256 * 1024 },
    );
    return nonEmptyString(stdout);
  } catch {
    return undefined;
  }
}

async function readCursorCliAuthFileToken(cliRoot: string): Promise<string | undefined> {
  try {
    const raw = await readFile(join(cliRoot, "auth.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return undefined;
    return nonEmptyString(parsed.accessToken);
  } catch {
    return undefined;
  }
}

async function readCursorDesktopAuth(dbPath: string): Promise<{
  accessToken?: string;
  membershipType?: string;
} | undefined> {
  const query = "SELECT key, value FROM ItemTable WHERE key IN ('cursorAuth/accessToken', 'cursorAuth/stripeMembershipType')";
  const outcome = await querySqliteReadOnly(dbPath, query);
  if (outcome.status !== "ok") return undefined;

  const byKey = new Map<string, string>();
  for (const row of outcome.rows) {
    const key = nonEmptyString(row.key);
    const val = nonEmptyString(row.value);
    if (key && val) byKey.set(key, val);
  }
  const accessToken = byKey.get("cursorAuth/accessToken");
  if (!accessToken) return undefined;
  return {
    accessToken,
    membershipType: byKey.get("cursorAuth/stripeMembershipType"),
  };
}

/**
 * Reads local Cursor auth session (read-only) in priority order:
 * 1. macOS Keychain (`cursor-access-token` / `cursor-user`)
 * 2. Legacy CLI `~/.cursor/auth.json`
 * 3. Cursor Desktop IDE SQLite (`state.vscdb` `ItemTable`)
 */
export async function readCursorAuthSession(options: {
  env?: NodeJS.ProcessEnv;
  cursorHome?: string;
  desktopStateDbPath?: string;
  skipKeychain?: boolean;
  desktopOnlyUnderHome?: boolean;
  nowMs?: number;
} = {}): Promise<CursorAuthReadResult> {
  const env = options.env ?? process.env;
  const nowMs = options.nowMs ?? Date.now();
  const isolatedHome = options.desktopOnlyUnderHome ? options.env?.HOME?.trim() : undefined;
  if (options.desktopOnlyUnderHome && (!isolatedHome || !isAbsolute(isolatedHome))) {
    return { status: "missing" };
  }
  // Ignore inherited XDG, Windows profile and explicit path overrides in an isolated profile.
  const { cliRoots, desktopDbPaths } = resolveCursorAuthPaths(isolatedHome ? { HOME: isolatedHome } : env);
  const cliCandidates = isolatedHome ? [] : options.cursorHome ? [options.cursorHome] : cliRoots;
  const dbCandidates = !isolatedHome && options.desktopStateDbPath ? [options.desktopStateDbPath] : desktopDbPaths;

  let expiredSession: CursorAuthSession | undefined;

  const takeLive = (
    rawToken: string | undefined,
    source: CursorAuthSource,
    meta: { membershipType?: string } = {},
  ): CursorAuthSession | undefined => {
    if (!rawToken) return undefined;
    const token = parseCursorSessionToken(rawToken);
    if (!token) return undefined;
    const session: CursorAuthSession = {
      token,
      source,
      ...(meta.membershipType ? { membershipType: meta.membershipType } : {}),
    };
    if (isCursorSessionTokenExpired(token, nowMs)) {
      expiredSession ??= session;
      return undefined;
    }
    return session;
  };

  if (!isolatedHome && !options.skipKeychain && desktopUserHome(env) === homedir()) {
    const keychainToken = await readCursorKeychainToken();
    if (keychainToken) {
      const live = takeLive(keychainToken, "keychain");
      if (live) return { status: "ok", session: live };
    }
  }

  for (const cliRoot of cliCandidates) {
    const cliToken = await readCursorCliAuthFileToken(cliRoot);
    if (!cliToken) continue;
    const live = takeLive(cliToken, "cli");
    if (live) return { status: "ok", session: live };
  }

  for (const desktopDbPath of dbCandidates) {
    if (isolatedHome && !await isManagedAuthFile(isolatedHome, desktopDbPath)) continue;
    const desktop = await readCursorDesktopAuth(desktopDbPath);
    if (!desktop?.accessToken) continue;
    const live = takeLive(desktop.accessToken, "desktop", {
      membershipType: desktop.membershipType,
    });
    if (live) return { status: "ok", session: live };
  }

  if (expiredSession) {
    return { status: "ok", session: expiredSession };
  }

  return { status: "missing" };
}

function windowMinutesFor(startMs: number | null, endMs: number | null): number {
  if (startMs === null || endMs === null || endMs <= startMs) {
    return MONTHLY_WINDOW_MINUTES;
  }
  return Math.max(1, Math.round((endMs - startMs) / 60_000));
}

function periodLabels(periodMinutes: number): {
  id: string;
  shortZh: string;
  shortEn: string;
  detailZh: string;
  detailEn: string;
} {
  if (periodMinutes < SUB_MONTHLY_PERIOD_MINUTES) {
    return {
      id: "weekly",
      shortZh: "周",
      shortEn: "7d",
      detailZh: "每周",
      detailEn: "Weekly",
    };
  }
  return {
    id: "monthly",
    shortZh: "月",
    shortEn: "30d",
    detailZh: "每月",
    detailEn: "Monthly",
  };
}

function poolPercent(pool: Record<string, unknown> | undefined, percentField: string): number | undefined {
  if (!pool) return undefined;
  const used = finiteNumber(pool.used);
  const limit = finiteNumber(pool.limit);
  if (used !== undefined && limit !== undefined && limit > 0) {
    return (used / limit) * 100;
  }
  return finiteNumber(pool[percentField]);
}

function preferEnabledPool(
  primary: unknown,
  fallback: unknown,
): Record<string, unknown> | undefined {
  const p = isRecord(primary) ? primary : undefined;
  const f = isRecord(fallback) ? fallback : undefined;
  if (p?.enabled === false && f?.enabled === true) return f;
  return p ?? f;
}

export interface MappedCursorUsage {
  windows: QuotaWindow[];
  plan?: string;
  rawMembershipType?: string;
  isUnlimited: boolean;
  periodMinutes: number;
  hasPlanPools: boolean;
  allPlanPoolsZero: boolean;
  onDemandWindow?: QuotaWindow;
}

/** Maps Cursor `/api/usage-summary` response into Moshi `QuotaWindow[]` and plan metadata. */
export function mapCursorUsageSummary(data: unknown): MappedCursorUsage {
  if (!isRecord(data)) {
    return {
      windows: [],
      isUnlimited: false,
      periodMinutes: MONTHLY_WINDOW_MINUTES,
      hasPlanPools: false,
      allPlanPoolsZero: false,
    };
  }

  const startMs = parseCursorTimestampMs(data.billingCycleStart);
  const endMs = parseCursorTimestampMs(data.billingCycleEnd);
  const periodMinutes = windowMinutesFor(startMs, endMs);
  const resetsAt = endMs !== null ? new Date(endMs).toISOString() : undefined;
  const period = periodLabels(periodMinutes);

  const individual = isRecord(data.individualUsage) ? data.individualUsage : undefined;
  const planPool = preferEnabledPool(individual?.plan, individual?.overall);
  const planEnabled = planPool?.enabled !== false;

  const planBuckets: QuotaWindow[] = [];
  const autoPercent = planEnabled ? finiteNumber(planPool?.autoPercentUsed) : undefined;
  if (autoPercent !== undefined) {
    planBuckets.push({
      id: "cursor-models",
      label: "Cursor 模型",
      labelEn: "Cursor Models",
      detailLabel: `Cursor 模型 · ${period.detailZh}`,
      detailLabelEn: `Cursor Models · ${period.detailEn}`,
      usedPercent: clampPercent(autoPercent),
      ...(resetsAt ? { resetsAt } : {}),
      group: "primary",
    });
  }

  const apiPercent = planEnabled ? finiteNumber(planPool?.apiPercentUsed) : undefined;
  if (apiPercent !== undefined) {
    planBuckets.push({
      id: "other-models",
      label: "其他模型",
      labelEn: "Other Models",
      detailLabel: `其他模型 · ${period.detailZh}`,
      detailLabelEn: `Other Models · ${period.detailEn}`,
      usedPercent: clampPercent(apiPercent),
      ...(resetsAt ? { resetsAt } : {}),
      group: "secondary",
    });
  }

  const onDemandPool = isRecord(individual?.onDemand) ? individual.onDemand : undefined;
  const onDemandPercent =
    onDemandPool?.enabled === true ? poolPercent(onDemandPool, "totalPercentUsed") : undefined;
  const onDemandWindow: QuotaWindow | undefined =
    onDemandPercent !== undefined
      ? {
          id: "on-demand",
          label: "按需",
          labelEn: "On-demand",
          detailLabel: `按需用量 · ${period.detailZh}`,
          detailLabelEn: `On-demand · ${period.detailEn}`,
          usedPercent: clampPercent(onDemandPercent),
          ...(resetsAt ? { resetsAt } : {}),
          group: "extra",
        }
      : undefined;

  const totalPercent = planEnabled
    ? (finiteNumber(planPool?.totalPercentUsed) ?? poolPercent(planPool, "totalPercentUsed"))
    : undefined;

  const windows: QuotaWindow[] = [...planBuckets];
  if (windows.length === 0 && totalPercent !== undefined) {
    windows.push({
      id: period.id,
      label: period.shortZh,
      labelEn: period.shortEn,
      detailLabel: `${period.detailZh}额度`,
      detailLabelEn: `${period.detailEn} quota`,
      usedPercent: clampPercent(totalPercent),
      ...(resetsAt ? { resetsAt } : {}),
      group: "primary",
    });
  }
  if (onDemandWindow) {
    windows.push(onDemandWindow);
  }

  const rawMembershipType = nonEmptyString(data.membershipType);
  const plan = formatCursorPlan(rawMembershipType);

  return {
    windows,
    ...(plan ? { plan } : {}),
    ...(rawMembershipType ? { rawMembershipType } : {}),
    isUnlimited: data.isUnlimited === true,
    periodMinutes,
    hasPlanPools: planBuckets.length > 0,
    allPlanPoolsZero: planBuckets.length > 0 && planBuckets.every((w) => w.usedPercent === 0),
    ...(onDemandWindow ? { onDemandWindow } : {}),
  };
}

/** Maps Cursor current-period usage from the native dashboard service. */
export function mapCursorCurrentPeriodUsage(payload: unknown): MappedCursorUsage | null {
  if (!isRecord(payload) || !isRecord(payload.planUsage)) return null;
  const startMs = parseCursorTimestampMs(payload.billingCycleStart);
  const endMs = parseCursorTimestampMs(payload.billingCycleEnd);
  if (startMs === null || endMs === null || endMs <= startMs) return null;

  const spend = isRecord(payload.spendLimitUsage) ? payload.spendLimitUsage : undefined;
  const plan = payload.planUsage;
  const mapped = mapCursorUsageSummary({
    billingCycleStart: startMs,
    billingCycleEnd: endMs,
    membershipType: payload.membershipType,
    isUnlimited: payload.isUnlimited,
    individualUsage: {
      plan: { ...plan, used: plan.used ?? plan.includedSpend ?? plan.totalSpend },
      onDemand: spend && { enabled: true, used: spend.individualUsed, limit: spend.individualLimit },
    },
  });
  return mapped.windows.length > 0 ? mapped : null;
}

function addOneMonthUtc(startMs: number): number {
  const start = new Date(startMs);
  const year = start.getUTCFullYear();
  const month = start.getUTCMonth();
  const lastDayOfNextMonth = new Date(Date.UTC(year, month + 2, 0)).getUTCDate();
  return Date.UTC(
    year,
    month + 1,
    Math.min(start.getUTCDate(), lastDayOfNextMonth),
    start.getUTCHours(),
    start.getUTCMinutes(),
    start.getUTCSeconds(),
    start.getUTCMilliseconds(),
  );
}

/** Maps legacy Cursor `/api/usage?user=...` per-model request quotas. */
export function mapCursorLegacyRequestQuota(payload: unknown): QuotaWindow | null {
  if (!isRecord(payload)) return null;
  const quotas: Array<{ name: string; used: number; limit: number }> = [];
  for (const [name, value] of Object.entries(payload)) {
    if (!isRecord(value)) continue;
    const limit = finiteNumber(value.maxRequestUsage);
    const used = finiteNumber(value.numRequests);
    if (limit === undefined || limit <= 0 || used === undefined) continue;
    quotas.push({ name, used, limit });
  }
  if (quotas.length === 0) return null;
  const quota = quotas.find((q) => q.name === "gpt-4") ?? quotas.sort((a, b) => b.limit - a.limit)[0];
  if (!quota) return null;

  const startOfMonth = parseCursorTimestampMs(payload.startOfMonth);
  const resetsAt = startOfMonth !== null ? new Date(addOneMonthUtc(startOfMonth)).toISOString() : undefined;

  return {
    id: "monthly",
    label: "月",
    labelEn: "30d",
    detailLabel: "每月请求额度",
    detailLabelEn: "Monthly request quota",
    usedPercent: clampPercent((quota.used / quota.limit) * 100),
    ...(resetsAt ? { resetsAt } : {}),
    group: "primary",
  };
}

/** Pure parser for pluggable Cursor quota payloads. */
export function parseCursorQuota(raw: unknown): { plan?: string; windows: QuotaWindow[] } {
  if (!isRecord(raw)) return { windows: [] };
  const plan = typeof raw.plan === "string" && raw.plan.trim() ? raw.plan.trim() : undefined;

  if (Array.isArray(raw.windows)) {
    const normalized: QuotaWindow[] = [];
    for (const item of raw.windows) {
      if (!isRecord(item)) continue;
      if (typeof item.id !== "string" || typeof item.label !== "string" || typeof item.detailLabel !== "string") {
        continue;
      }
      const used = extractUsedPercent(item);
      if (used === undefined) continue;
      const resetsAt = normalizeIsoTimestamp(item.resetsAt ?? item.resets_at);
      normalized.push({
        id: item.id,
        label: item.label,
        ...(typeof item.labelEn === "string" ? { labelEn: item.labelEn } : {}),
        detailLabel: item.detailLabel,
        ...(typeof item.detailLabelEn === "string" ? { detailLabelEn: item.detailLabelEn } : {}),
        usedPercent: used,
        ...(resetsAt ? { resetsAt } : {}),
        ...(typeof item.group === "string" ? { group: item.group } : {}),
      });
    }
    if (normalized.length > 0) {
      return { ...(plan ? { plan } : {}), windows: normalized };
    }
  }

  const windows: QuotaWindow[] = [];
  const primary = raw.primary ?? raw.weekly;
  const primaryUsed = extractUsedPercent(primary);
  if (primaryUsed !== undefined && isRecord(primary)) {
    const resetsAt = normalizeIsoTimestamp(primary.resetsAt ?? primary.resets_at);
    windows.push({
      id: raw.primary ? "primary" : "weekly",
      label: raw.primary ? "主额度" : "周",
      labelEn: raw.primary ? "Primary" : "7d",
      detailLabel: raw.primary ? "主配额窗口" : "每周窗口",
      detailLabelEn: raw.primary ? "Primary quota" : "Weekly window",
      usedPercent: primaryUsed,
      ...(resetsAt ? { resetsAt } : {}),
      group: "primary",
    });
  }

  const secondary = raw.secondary ?? raw.monthly;
  const secondaryUsed = extractUsedPercent(secondary);
  if (secondaryUsed !== undefined && isRecord(secondary)) {
    const resetsAt = normalizeIsoTimestamp(secondary.resetsAt ?? secondary.resets_at);
    windows.push({
      id: raw.monthly ? "monthly" : "secondary",
      label: raw.monthly ? "月" : "周期",
      labelEn: raw.monthly ? "30d" : "Secondary",
      detailLabel: raw.monthly ? "每月额度" : "周期额度",
      detailLabelEn: raw.monthly ? "Monthly quota" : "Secondary quota",
      usedPercent: secondaryUsed,
      ...(resetsAt ? { resetsAt } : {}),
      group: "secondary",
    });
  }

  return { ...(plan ? { plan } : {}), windows };
}

export function createCursorRateLimitProvider(
  options: CursorProviderOptions = {},
): RateLimitProvider {
  const now = options.now ?? (() => new Date());

  return {
    id: "cursor",
    async fetch(fetchOptions?: RateLimitFetchOptions): Promise<ProviderQuotaSnapshot> {
      fetchOptions?.signal?.throwIfAborted();
      const updatedAt = now().toISOString();

      if (options.readQuota) {
        try {
          const raw = await options.readQuota(fetchOptions);
          if (raw) {
            const parsed = parseCursorQuota(raw);
            if (parsed.windows.length > 0) {
              return {
                provider: "cursor",
                ...(parsed.plan ? { plan: parsed.plan } : {}),
                status: "ok",
                windows: parsed.windows,
                updatedAt,
              };
            }
          }
        } catch {
          return {
            provider: "cursor",
            status: "error",
            windows: [],
            updatedAt,
            error: "读取 Cursor 额度失败",
          };
        }
      }

      const authFailure = (): ProviderQuotaSnapshot => ({
        provider: "cursor", status: "error", windows: [], updatedAt, error: "读取 Cursor 登录状态失败",
      });
      let resolvedEnv: NodeJS.ProcessEnv;
      let authRead: CursorAuthReadResult;
      try {
        if (!options.disableKeychain && options.detectInstalled && !options.readAuthSession && !options.fetchFn) {
          const installed = await options.detectInstalled().catch(() => false);
          if (!installed) {
            return {
              provider: "cursor",
              status: "unauthenticated",
              windows: [],
              updatedAt,
              error: "未检测到 Cursor 登录状态",
            };
          }
        }

        resolvedEnv = options.env ? await options.env() : options.disableKeychain ? {} : process.env;
        fetchOptions?.signal?.throwIfAborted();
        authRead = options.readAuthSession
          ? await options.readAuthSession()
          : await readCursorAuthSession({
              env: resolvedEnv,
              cursorHome: options.cursorHome,
              desktopOnlyUnderHome: options.disableKeychain,
              nowMs: now().getTime(),
            });
      } catch {
        fetchOptions?.signal?.throwIfAborted();
        return authFailure();
      }

      if (authRead.status === "missing") {
        return {
          provider: "cursor",
          status: "unauthenticated",
          windows: [],
          updatedAt,
          error: "未检测到 Cursor 登录状态，请登录 Cursor IDE 或运行 cursor-agent login",
        };
      }
      if (authRead.status === "error") return authFailure();

      const { session } = authRead;
      const fallbackPlan = formatCursorPlan(session.membershipType);

      if (isCursorSessionTokenExpired(session.token, now().getTime())) {
        return {
          provider: "cursor",
          ...(fallbackPlan ? { plan: fallbackPlan } : {}),
          status: "unauthenticated",
          windows: [],
          updatedAt,
          error: "Cursor 登录已过期，请重新登录 Cursor 或运行 cursor-agent login",
        };
      }

      // Use the account's native read-only usage RPC. No browser session is needed.
      const base = { provider: "cursor" as const, updatedAt, windows: [], ...(fallbackPlan ? { plan: fallbackPlan } : {}) };
      try {
        const response = await rateLimitFetch(CURSOR_CURRENT_PERIOD_USAGE_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${session.token.raw}`,
            "Connect-Protocol-Version": "1",
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: "{}",
          redirect: "manual",
          credentials: "omit",
          signal: fetchOptions?.signal,
          timeoutMs: API_TIMEOUT_MS,
          env: resolvedEnv,
          fetchFn: options.fetchFn,
        });
        if (response.status === 401 || response.status === 403) {
          return { ...base, status: "unauthenticated", error: "Cursor 登录已过期，请重新登录 Cursor 或运行 cursor-agent login" };
        }
        if (!response.ok) {
          return { ...base, status: "error", error: `Cursor 额度查询失败 (HTTP ${response.status})` };
        }
        const payload: unknown = await response.json().catch(() => undefined);
        if (!isRecord(payload)) return { ...base, status: "error", error: "无法解析 Cursor 额度响应" };
        const mapped = mapCursorCurrentPeriodUsage(payload) ?? mapCursorUsageSummary(payload);
        const plan = mapped.plan ?? fallbackPlan;
        if (mapped.isUnlimited) {
          return { ...base, plan, status: "ok", note: "无限额度计划", noteEn: "Unlimited usage plan" };
        }
        if (mapped.windows.length) return { ...base, plan, status: "ok", windows: mapped.windows };
        const legacy = mapCursorLegacyRequestQuota(payload);
        if (legacy) return { ...base, plan, status: "ok", windows: [legacy] };
        return { ...base, plan, status: "unavailable", error: "当前 Cursor 账号未返回可用配额" };
      } catch {
        return { ...base, status: "error", error: "Cursor 额度请求失败" };
      }
    },
  };
}
