import { spawn } from "node:child_process";
import type { Dirent } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  clampPercent,
  type ProviderQuotaSnapshot,
  type QuotaWindow,
} from "../../shared/rate-limits";
import type { RateLimitFetchOptions, RateLimitProvider } from "./types";
import { isRecord, nonEmptyString, normalizeIsoTimestamp, resolveCliBinary } from "./utils";

const TAIL_CHUNK_BYTES = 64 * 1024;
const MAX_SCAN_BYTES_PER_FILE = 512 * 1024;
const MAX_FILES_TO_INSPECT = 60;
const MAX_DIR_DEPTH = 5;
const DEFAULT_CODEX_BUCKET_ID = "codex";
const MAX_BUCKET_AGE_DIFF_MS = 7 * 24 * 60 * 60 * 1000;

export const CODEX_APP_SERVER_PROBE_ARGS = [
  "-c",
  "approval_policy=never",
  "-c",
  "features.plugins=false",
  "app-server",
] as const;

const RPC_INIT_TIMEOUT_MS = 12_000;
const RPC_READ_TIMEOUT_MS = 10_000;
const RPC_MAX_STDOUT_BUFFER_BYTES = 512 * 1024;
const RPC_ERROR_MAX_LENGTH = 120;
const RPC_ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu;
const RPC_CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu;
const RPC_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;
const RPC_TOKEN_LIKE_RE = /[\w-]{32,}/gu;
const CODEX_SESSION_WINDOW_MINUTES = 300;
const CODEX_WEEKLY_WINDOW_MINUTES = 10_080;
const CODEX_WINDOW_DURATION_TOLERANCE_MINUTES = 1;

export interface ParsedCodexRateLimits {
  windows: QuotaWindow[];
  plan?: string;
  recordedAt?: string;
  limitId?: string;
  limitName?: string;
}

export interface CodexAuthInfo {
  authenticated: boolean;
  plan?: string;
}

export interface CodexResetCreditsSummary {
  availableCount: number | null;
  totalEarnedCount?: number;
  nextExpiresAt?: string;
}

export interface CodexLiveUsageResult {
  status: "ok" | "unauthenticated" | "unavailable" | "error";
  windows: QuotaWindow[];
  plan?: string;
  resetCredits?: CodexResetCreditsSummary;
  note?: string;
  noteEn?: string;
  error?: string;
}

export interface CodexScanResult {
  foundFiles: number;
  latest?: ParsedCodexRateLimits;
}

export interface CodexProviderOptions {
  codexHome?: string;
  env?: (accountId?: string) => Promise<NodeJS.ProcessEnv> | NodeJS.ProcessEnv;
  now?: () => Date;
  /** Allow quota lookup through the locally installed Codex CLI. */
  probeLocalCli?: boolean;
  /** Injectable `codex app-server` JSON-RPC probe for deterministic unit tests. */
  readViaRpc?: (options: {
    codexHome: string;
    env: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  }) => Promise<CodexLiveUsageResult | undefined>;
}

function normalizeResetTimestamp(
  value: unknown,
  resetsInSeconds?: unknown,
  baseTimestamp?: string,
): string | undefined {
  const direct = normalizeIsoTimestamp(value);
  if (direct) return direct;
  if (
    typeof resetsInSeconds === "number" &&
    Number.isFinite(resetsInSeconds) &&
    resetsInSeconds >= 0 &&
    baseTimestamp
  ) {
    const baseMs = Date.parse(baseTimestamp);
    if (Number.isFinite(baseMs)) {
      return new Date(baseMs + resetsInSeconds * 1000).toISOString();
    }
  }
  return undefined;
}

/** Formats a Codex plan_type string into a concise display label. */
export function formatCodexPlan(planType: unknown): string | undefined {
  const raw = nonEmptyString(planType);
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (lower === "plus") return "Plus";
  if (lower === "pro") return "Pro";
  if (lower === "prolite" || lower === "pro_lite") return "Prolite";
  if (lower === "team") return "Team";
  if (lower === "enterprise") return "Enterprise";
  if (lower === "edu") return "Edu";
  if (lower === "free") return "Free";
  return raw.replace(/[_-]+/gu, " ").replace(/\b[a-z]/gu, (ch) => ch.toUpperCase());
}

function describeCodexWindow(
  slot: "primary" | "secondary",
  windowMinutes: unknown,
): { id: string; label: string; labelEn: string; detailLabel: string; detailLabelEn: string; group: string } {
  const mins =
    typeof windowMinutes === "number" && Number.isFinite(windowMinutes) && windowMinutes > 0
      ? Math.round(windowMinutes)
      : slot === "primary"
        ? CODEX_SESSION_WINDOW_MINUTES
        : CODEX_WEEKLY_WINDOW_MINUTES;

  if (Math.abs(mins - CODEX_SESSION_WINDOW_MINUTES) <= CODEX_WINDOW_DURATION_TOLERANCE_MINUTES) {
    return {
      id: "5h",
      label: "5h",
      labelEn: "5h",
      detailLabel: "5 小时窗口",
      detailLabelEn: "5-hour window",
      group: "primary",
    };
  }
  if (Math.abs(mins - CODEX_WEEKLY_WINDOW_MINUTES) <= CODEX_WINDOW_DURATION_TOLERANCE_MINUTES) {
    return {
      id: "weekly",
      label: "周",
      labelEn: "7d",
      detailLabel: "每周窗口",
      detailLabelEn: "Weekly window",
      group: "secondary",
    };
  }
  if (mins % (60 * 24) === 0) {
    const days = mins / (60 * 24);
    return {
      id: `${days}d`,
      label: `${days}天`,
      labelEn: `${days}d`,
      detailLabel: `${days} 天窗口`,
      detailLabelEn: `${days}-day window`,
      group: slot,
    };
  }
  if (mins % 60 === 0) {
    const hours = mins / 60;
    return {
      id: `${hours}h`,
      label: `${hours}h`,
      labelEn: `${hours}h`,
      detailLabel: `${hours} 小时窗口`,
      detailLabelEn: `${hours}-hour window`,
      group: slot,
    };
  }
  return {
    id: `${mins}m`,
    label: `${mins}m`,
    labelEn: `${mins}m`,
    detailLabel: `${mins} 分钟窗口`,
    detailLabelEn: `${mins}-minute window`,
    group: slot,
  };
}

function normalizeBucketKey(limitId?: string): string {
  const trimmed = limitId?.trim().toLowerCase();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_CODEX_BUCKET_ID;
}

function formatBucketLabel(limitId: string, limitName?: string): string {
  if (limitName) return limitName;
  const cleaned = limitId.replace(/^codex[_-]?/iu, "").trim() || limitId;
  return cleaned
    .replace(/[_-]+/gu, " ")
    .replace(/\b[a-z]/gu, (ch) => ch.toUpperCase());
}

function parseCodexWindow(
  slot: "primary" | "secondary",
  raw: unknown,
  fallbackTimestamp?: string,
  bucket?: { id: string; label: string },
): QuotaWindow | undefined {
  if (!isRecord(raw)) return undefined;
  const used = raw.used_percent ?? raw.usedPercent;
  if (typeof used !== "number" || !Number.isFinite(used)) return undefined;

  const durationMins =
    raw.window_minutes ??
    raw.windowMinutes ??
    raw.windowDurationMins ??
    (typeof raw.limit_window_seconds === "number" && Number.isFinite(raw.limit_window_seconds) && raw.limit_window_seconds > 0
      ? Math.ceil(raw.limit_window_seconds / 60)
      : undefined);

  const descriptor = describeCodexWindow(slot, durationMins);
  const resetsAt = normalizeResetTimestamp(
    raw.resets_at ?? raw.resetsAt ?? raw.reset_at ?? raw.resetAt,
    raw.resets_in_seconds ?? raw.resetsInSeconds,
    fallbackTimestamp,
  );

  if (bucket) {
    const safeBucketSlug = bucket.id.replace(/[^a-z0-9_-]+/giu, "-");
    return {
      id: `${safeBucketSlug}:${descriptor.id}`,
      label: `${bucket.label} ${descriptor.label}`,
      labelEn: `${bucket.label} ${descriptor.labelEn}`,
      detailLabel: `${bucket.label} · ${descriptor.detailLabel}`,
      detailLabelEn: `${bucket.label} · ${descriptor.detailLabelEn}`,
      usedPercent: clampPercent(used),
      ...(resetsAt ? { resetsAt } : {}),
      group: bucket.id,
    };
  }

  return {
    id: descriptor.id,
    label: descriptor.label,
    labelEn: descriptor.labelEn,
    detailLabel: descriptor.detailLabel,
    detailLabelEn: descriptor.detailLabelEn,
    usedPercent: clampPercent(used),
    ...(resetsAt ? { resetsAt } : {}),
    group: descriptor.group,
  };
}

function orderCodexWindows(windows: QuotaWindow[]): QuotaWindow[] {
  const rank = (win: QuotaWindow): number => {
    if (win.id === "5h") return 0;
    if (win.id === "weekly") return 1;
    if (win.id === "monthly") return 2;
    return 3;
  };
  return [...windows].sort((a, b) => rank(a) - rank(b));
}

function parseIndividualLimitWindow(raw: unknown): QuotaWindow | undefined {
  if (!isRecord(raw)) return undefined;
  const remaining = raw.remaining_percent ?? raw.remainingPercent;
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) return undefined;
  const resetsAt = normalizeResetTimestamp(raw.reset_at ?? raw.resetsAt ?? raw.resets_at);
  return {
    id: "monthly",
    label: "月",
    labelEn: "30d",
    detailLabel: "每月消费上限",
    detailLabelEn: "Monthly spend limit",
    usedPercent: clampPercent(100 - remaining),
    ...(resetsAt ? { resetsAt } : {}),
    group: "monthly",
  };
}

function parseResetCredits(raw: unknown): CodexResetCreditsSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const rawCredits = Array.isArray(raw.credits) ? raw.credits : undefined;
  const availableFromArray = rawCredits
    ? rawCredits.filter(
        (entry) => isRecord(entry) && typeof entry.status === "string" && entry.status.toLowerCase() === "available",
      ).length
    : undefined;
  const rawAvailable = raw.available_count ?? raw.availableCount;
  const availableCount =
    typeof rawAvailable === "number" && Number.isFinite(rawAvailable)
      ? Math.max(0, Math.floor(rawAvailable))
      : availableFromArray;
  if (availableCount === undefined && !("availableCount" in raw || "available_count" in raw)) return undefined;

  const rawTotal = raw.total_earned_count ?? raw.totalEarnedCount;
  const totalEarnedCount =
    typeof rawTotal === "number" && Number.isFinite(rawTotal)
      ? Math.max(0, Math.floor(rawTotal))
      : undefined;

  let nextExpiresAt = normalizeResetTimestamp(raw.next_expires_at ?? raw.nextExpiresAt);
  if (!nextExpiresAt && rawCredits) {
    const expiries: number[] = [];
    for (const entry of rawCredits) {
      if (!isRecord(entry)) continue;
      if (typeof entry.status === "string" && entry.status.toLowerCase() !== "available") continue;
      const iso = normalizeResetTimestamp(entry.expires_at ?? entry.expiresAt);
      if (iso) {
        const ms = Date.parse(iso);
        if (Number.isFinite(ms)) expiries.push(ms);
      }
    }
    expiries.sort((a, b) => a - b);
    if (expiries.length > 0) nextExpiresAt = new Date(expiries[0]).toISOString();
  }

  return {
    availableCount: availableCount ?? null,
    ...(totalEarnedCount !== undefined ? { totalEarnedCount } : {}),
    ...(nextExpiresAt ? { nextExpiresAt } : {}),
  };
}

function formatCodexNotes(
  resetCredits?: CodexResetCreditsSummary,
  creditsRaw?: unknown,
): { note?: string; noteEn?: string } {
  const partsZh: string[] = [];
  const partsEn: string[] = [];

  if (resetCredits?.availableCount && resetCredits.availableCount > 0) {
    partsZh.push(`重置额度：${resetCredits.availableCount} 次可用`);
    partsEn.push(`Reset credits: ${resetCredits.availableCount} available`);
  }

  if (isRecord(creditsRaw) && (creditsRaw.hasCredits === true || creditsRaw.unlimited === true)) {
    if (creditsRaw.unlimited === true) {
      partsZh.push("扩展积分：无限");
      partsEn.push("Credits: Unlimited");
    } else {
      const parsed =
        typeof creditsRaw.balance === "string" && creditsRaw.balance.trim()
          ? Number(creditsRaw.balance)
          : creditsRaw.balance;
      if (typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0) {
        const formatted = Number.isInteger(parsed) ? String(parsed) : parsed.toFixed(2);
        partsZh.push(`扩展积分余额：${formatted}`);
        partsEn.push(`Credit balance: ${formatted}`);
      }
    }
  }

  if (partsZh.length === 0) return {};
  return {
    note: partsZh.join(" · "),
    noteEn: partsEn.join(" · "),
  };
}

/**
 * Pure parser for ChatGPT backend `/backend-api/wham/usage` JSON payload.
 */
export function parseCodexBackendUsageResponse(payload: unknown): CodexLiveUsageResult | undefined {
  if (!isRecord(payload)) return undefined;
  const plan = formatCodexPlan(payload.plan_type ?? payload.planType);
  const resetCredits = parseResetCredits(payload.rate_limit_reset_credits ?? payload.rateLimitResetCredits);
  if (!plan && !resetCredits && !isRecord(payload.rate_limit) && !isRecord(payload.spend_control)) {
    return undefined;
  }

  const rateLimit = isRecord(payload.rate_limit) ? payload.rate_limit : undefined;
  const rawWindows: QuotaWindow[] = [];
  const primary = parseCodexWindow("primary", rateLimit?.primary_window ?? rateLimit?.primary);
  if (primary) rawWindows.push(primary);
  const secondary = parseCodexWindow("secondary", rateLimit?.secondary_window ?? rateLimit?.secondary);
  if (secondary) rawWindows.push(secondary);

  // Deduplicate if primary and secondary collapsed to the same id.
  const deduped = new Map<string, QuotaWindow>();
  for (const win of rawWindows) {
    if (!deduped.has(win.id)) deduped.set(win.id, win);
  }
  const windows = orderCodexWindows([...deduped.values()]);

  if (windows.length === 0 && isRecord(payload.spend_control)) {
    const monthly = parseIndividualLimitWindow(payload.spend_control.individual_limit);
    if (monthly) windows.push(monthly);
  }

  const notes = formatCodexNotes(resetCredits, payload.credits);

  return {
    status: windows.length > 0 ? "ok" : "unavailable",
    windows,
    ...(plan ? { plan } : {}),
    ...(resetCredits ? { resetCredits } : {}),
    ...notes,
  };
}

/**
 * Pure parser for `codex app-server` `account/rateLimits/read` JSON-RPC result.
 */
export function parseCodexRpcRateLimits(result: unknown): CodexLiveUsageResult | undefined {
  if (!isRecord(result)) return undefined;
  if (typeof result.status === "string" && /^(?:unauthenticated|signed[-_ ]?out)$/iu.test(result.status)) {
    return { status: "unauthenticated", windows: [] };
  }

  const rateLimits = isRecord(result.rateLimits)
    ? result.rateLimits
    : isRecord(result.rate_limits)
      ? result.rate_limits
      : undefined;

  const windows: QuotaWindow[] = [];
  const seenIds = new Set<string>();
  const addWindow = (win: QuotaWindow | undefined): void => {
    if (!win || seenIds.has(win.id)) return;
    seenIds.add(win.id);
    windows.push(win);
  };

  let plan = formatCodexPlan(rateLimits?.planType ?? rateLimits?.plan_type);

  if (rateLimits) {
    const primary = parseCodexWindow("primary", rateLimits.primary);
    const secondary = parseCodexWindow("secondary", rateLimits.secondary);
    for (const win of orderCodexWindows([primary, secondary].filter((w): w is QuotaWindow => Boolean(w)))) {
      addWindow(win);
    }
  }

  const byLimitId = isRecord(result.rateLimitsByLimitId)
    ? result.rateLimitsByLimitId
    : isRecord(result.rate_limits_by_limit_id)
      ? result.rate_limits_by_limit_id
      : undefined;

  if (byLimitId) {
    const entries = Object.entries(byLimitId).sort(([keyA], [keyB]) => {
      const aDefault = normalizeBucketKey(keyA) === DEFAULT_CODEX_BUCKET_ID ? 0 : 1;
      const bDefault = normalizeBucketKey(keyB) === DEFAULT_CODEX_BUCKET_ID ? 0 : 1;
      return aDefault - bDefault || keyA.localeCompare(keyB);
    });
    for (const [key, entry] of entries) {
      const parsed = parseCodexRateLimitsObject(entry, undefined, key);
      if (!parsed) continue;
      if (!plan && parsed.plan) plan = parsed.plan;
      for (const win of orderCodexWindows(parsed.windows)) {
        addWindow(win);
      }
    }
  }

  if (windows.length === 0 && rateLimits) {
    const monthly = parseIndividualLimitWindow(rateLimits.individualLimit ?? rateLimits.individual_limit);
    addWindow(monthly);
  }

  const resetCredits = parseResetCredits(result.rateLimitResetCredits ?? result.rate_limit_reset_credits);
  const notes = formatCodexNotes(resetCredits, rateLimits?.credits);

  if (windows.length === 0 && !plan && !resetCredits) {
    return undefined;
  }

  return {
    status: windows.length > 0 ? "ok" : "unavailable",
    windows,
    ...(plan ? { plan } : {}),
    ...(resetCredits ? { resetCredits } : {}),
    ...notes,
  };
}

/**
 * Pure parser for a Codex `rate_limits` object (extracting primary/secondary windows, limit bucket, and plan_type).
 */
export function parseCodexRateLimitsObject(
  raw: unknown,
  fallbackTimestamp?: string,
  fallbackLimitId?: string,
): ParsedCodexRateLimits | undefined {
  if (!isRecord(raw)) return undefined;

  const limitId = nonEmptyString(raw.limit_id ?? raw.limitId) ?? nonEmptyString(fallbackLimitId);
  const limitName = nonEmptyString(raw.limit_name ?? raw.limitName);
  const bucketKey = normalizeBucketKey(limitId);
  const bucket = bucketKey !== DEFAULT_CODEX_BUCKET_ID && limitId
    ? { id: bucketKey, label: formatBucketLabel(limitId, limitName) }
    : undefined;

  const windows: QuotaWindow[] = [];
  const primary = parseCodexWindow("primary", raw.primary, fallbackTimestamp, bucket);
  if (primary) windows.push(primary);
  const secondary = parseCodexWindow("secondary", raw.secondary, fallbackTimestamp, bucket);
  if (secondary) windows.push(secondary);

  if (windows.length === 0) return undefined;

  const plan = formatCodexPlan(raw.plan_type ?? raw.planType);
  const recordedAt = fallbackTimestamp ? normalizeResetTimestamp(fallbackTimestamp) : undefined;

  return {
    windows,
    ...(plan ? { plan } : {}),
    ...(recordedAt ? { recordedAt } : {}),
    ...(limitId ? { limitId } : {}),
    ...(limitName ? { limitName } : {}),
  };
}

function parseCodexRateLimitRecordsFromLine(line: string): ParsedCodexRateLimits[] {
  const trimmed = line.trim();
  if (!trimmed || (!trimmed.includes("rate_limits") && !trimmed.includes("rateLimits"))) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];

  const timestamp = nonEmptyString(parsed.timestamp);
  const payload = isRecord(parsed.payload) ? parsed.payload : undefined;
  const payloadInfo = payload && isRecord(payload.info) ? payload.info : undefined;

  const records: ParsedCodexRateLimits[] = [];
  const byBucketMaps: unknown[] = [
    payload?.rate_limits_by_limit_id,
    payload?.rateLimitsByLimitId,
    payloadInfo?.rate_limits_by_limit_id,
    payloadInfo?.rateLimitsByLimitId,
    parsed.rate_limits_by_limit_id,
    parsed.rateLimitsByLimitId,
  ];
  for (const mapCandidate of byBucketMaps) {
    if (!isRecord(mapCandidate)) continue;
    for (const [key, entry] of Object.entries(mapCandidate)) {
      const record = parseCodexRateLimitsObject(entry, timestamp, key);
      if (record) records.push(record);
    }
  }

  const singleCandidates: unknown[] = [
    payload?.rate_limits,
    payload?.rateLimits,
    payloadInfo?.rate_limits,
    payloadInfo?.rateLimits,
    parsed.rate_limits,
    parsed.rateLimits,
  ];
  for (const candidate of singleCandidates) {
    const result = parseCodexRateLimitsObject(candidate, timestamp);
    if (result) {
      records.push(result);
      break;
    }
  }
  return records;
}

/**
 * Pure parser for a single Codex rollout JSONL line.
 * Supports `{ payload: { rate_limits } }`, `{ payload: { info: { rate_limits } } }`, and `{ rate_limits }`.
 */
export function parseCodexRateLimitLine(line: string): ParsedCodexRateLimits | undefined {
  return parseCodexRateLimitRecordsFromLine(line)[0];
}

async function readLatestRateLimitsByBucketFromFile(
  filePath: string,
): Promise<Map<string, ParsedCodexRateLimits>> {
  const foundByBucket = new Map<string, ParsedCodexRateLimits>();
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, "r");
    const fileStat = await handle.stat();
    if (fileStat.size <= 0) return foundByBucket;

    let position = fileStat.size;
    let scannedBytes = 0;
    let trailingPartial = "";

    const collectLine = (rawLine: string): void => {
      const records = parseCodexRateLimitRecordsFromLine(rawLine);
      for (const record of records) {
        const key = normalizeBucketKey(record.limitId);
        // Scanning backwards from EOF: the first occurrence per bucket is the newest in this file.
        if (!foundByBucket.has(key)) {
          foundByBucket.set(key, record);
        }
      }
    };

    while (position > 0 && scannedBytes < MAX_SCAN_BYTES_PER_FILE) {
      const toRead = Math.min(TAIL_CHUNK_BYTES, position, MAX_SCAN_BYTES_PER_FILE - scannedBytes);
      position -= toRead;
      const buffer = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buffer, 0, toRead, position);
      if (bytesRead <= 0) break;
      scannedBytes += bytesRead;

      const chunk = buffer.subarray(0, bytesRead).toString("utf8") + trailingPartial;
      const lines = chunk.split("\n");
      trailingPartial = position > 0 ? (lines.shift() ?? "") : "";

      for (let i = lines.length - 1; i >= 0; i--) {
        collectLine(lines[i]);
      }
    }

    if (trailingPartial) {
      collectLine(trailingPartial);
    }
    return foundByBucket;
  } catch {
    return foundByBucket;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

interface RolloutFileCandidate {
  path: string;
  mtimeMs: number;
}

interface TopRolloutTracker {
  foundFiles: number;
  /** Bounded top-K candidates (at most MAX_FILES_TO_INSPECT) kept sorted by mtimeMs desc. */
  top: RolloutFileCandidate[];
}

function compareCandidates(a: RolloutFileCandidate, b: RolloutFileCandidate): number {
  if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
  return a.path < b.path ? 1 : a.path > b.path ? -1 : 0;
}

function recordCandidate(tracker: TopRolloutTracker, candidate: RolloutFileCandidate): void {
  tracker.foundFiles += 1;
  const { top } = tracker;
  if (top.length < MAX_FILES_TO_INSPECT) {
    top.push(candidate);
    if (top.length === MAX_FILES_TO_INSPECT) top.sort(compareCandidates);
    return;
  }
  const worst = top[top.length - 1];
  if (compareCandidates(candidate, worst) >= 0) return;
  top[top.length - 1] = candidate;
  top.sort(compareCandidates);
}

async function collectTopRolloutFiles(
  dir: string,
  depth: number,
  tracker: TopRolloutTracker,
): Promise<void> {
  if (depth > MAX_DIR_DEPTH) return;
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectTopRolloutFiles(fullPath, depth + 1, tracker);
    } else if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) {
      try {
        const info = await stat(fullPath);
        recordCandidate(tracker, { path: fullPath, mtimeMs: info.mtimeMs });
      } catch {
        // File vanished during scan; skip.
      }
    }
  }
}

function recordTimestampMs(parsed: ParsedCodexRateLimits, fallbackMtimeMs: number): number {
  if (parsed.recordedAt) {
    const ms = Date.parse(parsed.recordedAt);
    if (Number.isFinite(ms)) return ms;
  }
  return fallbackMtimeMs;
}

/**
 * Walks `~/.codex/sessions` keeping the newest `MAX_FILES_TO_INSPECT` rollout files by `mtimeMs`
 * (regardless of directory/filename age, so resumed older conversations are never cut off) and
 * retains the most recent quota record per `limit_id` bucket so independent Codex buckets never
 * overwrite or mask one another.
 */
export async function findLatestCodexRateLimits(codexHome: string): Promise<CodexScanResult> {
  const tracker: TopRolloutTracker = { foundFiles: 0, top: [] };
  await collectTopRolloutFiles(join(codexHome, "sessions"), 0, tracker);
  await collectTopRolloutFiles(join(codexHome, "archived_sessions"), 0, tracker);

  const files = tracker.top.sort(compareCandidates);
  const buckets = new Map<string, { latest: ParsedCodexRateLimits; timestampMs: number }>();
  let newestEventMs = -Infinity;

  for (const candidate of files) {
    if (Number.isFinite(newestEventMs) && candidate.mtimeMs < newestEventMs - MAX_BUCKET_AGE_DIFF_MS) {
      break;
    }
    const perBucket = await readLatestRateLimitsByBucketFromFile(candidate.path);
    for (const [bucketKey, record] of perBucket.entries()) {
      const timestampMs = recordTimestampMs(record, candidate.mtimeMs);
      if (timestampMs > newestEventMs) newestEventMs = timestampMs;
      const existing = buckets.get(bucketKey);
      if (!existing || timestampMs > existing.timestampMs) {
        buckets.set(bucketKey, { latest: record, timestampMs });
      }
    }
  }

  if (buckets.size === 0) {
    return { foundFiles: tracker.foundFiles };
  }

  const orderedBuckets = [...buckets.entries()].sort(([keyA, valA], [keyB, valB]) => {
    if (keyA === DEFAULT_CODEX_BUCKET_ID && keyB !== DEFAULT_CODEX_BUCKET_ID) return -1;
    if (keyB === DEFAULT_CODEX_BUCKET_ID && keyA !== DEFAULT_CODEX_BUCKET_ID) return 1;
    if (valB.timestampMs !== valA.timestampMs) return valB.timestampMs - valA.timestampMs;
    return keyA.localeCompare(keyB);
  });

  const windows: QuotaWindow[] = [];
  let plan: string | undefined;
  let planTs = -Infinity;
  let recordedAt: string | undefined;
  let recordedAtMs = -Infinity;

  for (const [, entry] of orderedBuckets) {
    windows.push(...entry.latest.windows);
    if (entry.latest.plan && entry.timestampMs >= planTs) {
      plan = entry.latest.plan;
      planTs = entry.timestampMs;
    }
    if (entry.latest.recordedAt) {
      const ms = Date.parse(entry.latest.recordedAt);
      if (Number.isFinite(ms) && ms >= recordedAtMs) {
        recordedAtMs = ms;
        recordedAt = entry.latest.recordedAt;
      }
    }
  }

  return {
    foundFiles: tracker.foundFiles,
    latest: {
      windows,
      ...(plan ? { plan } : {}),
      ...(recordedAt ? { recordedAt } : {}),
    },
  };
}

function extractPlanFromJwt(token: string): string | undefined {
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const payloadRaw = Buffer.from(parts[1], "base64url").toString("utf8");
    const payload: unknown = JSON.parse(payloadRaw);
    if (!isRecord(payload)) return undefined;
    const authClaim = payload["https://api.openai.com/auth"];
    if (isRecord(authClaim)) {
      const plan = formatCodexPlan(authClaim.chatgpt_plan_type ?? authClaim.plan_type);
      if (plan) return plan;
    }
    return formatCodexPlan(payload.chatgpt_plan_type ?? payload.plan_type);
  } catch {
    return undefined;
  }
}

/** Reads `~/.codex/auth.json` in read-only mode without ever exposing or logging credentials. */
export async function readCodexAuthInfo(codexHome: string): Promise<CodexAuthInfo> {
  const authPath = join(codexHome, "auth.json");
  try {
    const raw = await readFile(authPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return { authenticated: false };

    const tokens = isRecord(parsed.tokens) ? parsed.tokens : undefined;
    const hasApiKey = nonEmptyString(parsed.OPENAI_API_KEY) !== undefined;
    const hasAccess = nonEmptyString(tokens?.access_token) !== undefined;
    const hasId = nonEmptyString(tokens?.id_token) !== undefined;
    const hasRefresh = nonEmptyString(tokens?.refresh_token) !== undefined;

    const authenticated = hasApiKey || hasAccess || hasId || hasRefresh;
    const directPlan = formatCodexPlan(parsed.plan_type ?? parsed.planType);
    const idToken = nonEmptyString(tokens?.id_token);
    const jwtPlan = idToken ? extractPlanFromJwt(idToken) : undefined;
    const plan = directPlan ?? jwtPlan;

    return {
      authenticated,
      ...(plan ? { plan } : {}),
    };
  } catch {
    return { authenticated: false };
  }
}

export function sanitizeCodexRpcError(raw: string): string {
  const cleaned = raw
    .replace(RPC_ANSI_ESCAPE_RE, "")
    .replace(RPC_CONTROL_CHAR_RE, "")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(RPC_EMAIL_RE, "[email]")
    .replace(RPC_TOKEN_LIKE_RE, "[redacted]");
  if (!cleaned) return "Codex RPC 返回错误";
  const chars = Array.from(cleaned);
  if (chars.length <= RPC_ERROR_MAX_LENGTH) return cleaned;
  return `${chars.slice(0, RPC_ERROR_MAX_LENGTH - 1).join("").trimEnd()}…`;
}

function isRpcAuthError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("not signed in") ||
    lower.includes("not logged in") ||
    /\b(?:signed|logged)[ -]out\b/u.test(lower) ||
    lower.includes("not authenticated") ||
    lower.includes("unauthenticated") ||
    lower.includes("unauthorized") ||
    /(?:expired|revoked|invalid)[_ ]refresh[_ ]token/u.test(lower) ||
    /refresh[_ ]token.*(?:expired|revoked|reused|already been used|invalid)/u.test(lower) ||
    lower.includes("sign in again") ||
    /\b401\b/u.test(lower)
  );
}

/**
 * Runs a short-lived read-only `codex app-server` JSON-RPC `account/rateLimits/read` probe
 * and guarantees child process cleanup.
 */
export async function fetchCodexRateLimitsViaRpc(options: {
  codexHome: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<CodexLiveUsageResult | undefined> {
  if (options.signal?.aborted) return undefined;
  const binary = await resolveCliBinary("codex", options.env);
  if (!binary) return undefined;

  return new Promise<CodexLiveUsageResult | undefined>((resolve) => {
    const child = spawn(binary, [...CODEX_APP_SERVER_PROBE_ARGS], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...options.env,
        CODEX_HOME: options.codexHome,
      },
    });

    let settled = false;
    let buffer = "";
    let stderr = "";
    let rpcId = 0;
    let initId = 0;
    let rateLimitsId: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const terminateChild = (): void => {
      try {
        child.stdin.end();
      } catch {
        // Ignore broken pipe.
      }
      if (!child.killed && child.exitCode === null) {
        child.kill("SIGTERM");
        const killTimer = setTimeout(() => {
          if (child.exitCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Already exited.
            }
          }
        }, 1_500);
        killTimer.unref?.();
      }
    };

    const finish = (result: CodexLiveUsageResult | undefined): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      terminateChild();
      resolve(result);
    };

    const armDeadline = (ms: number): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        finish({ status: "error", windows: [], error: "Codex RPC 请求超时" });
      }, ms);
      timer.unref?.();
    };

    const onAbort = (): void => {
      finish(undefined);
    };

    if (options.signal?.aborted) {
      finish(undefined);
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    armDeadline(RPC_INIT_TIMEOUT_MS);

    const sendRpc = (method: string, params: unknown = {}): number => {
      const id = ++rpcId;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return id;
    };

    const sendNotification = (method: string): void => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params: {} })}\n`);
    };

    child.stdin.on("error", () => {
      // Handled via close/error events.
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 16_000) stderr = stderr.slice(-16_000);
    });

    const handleRpcError = (errorObj: Record<string, unknown>): void => {
      const rawMsg = nonEmptyString(errorObj.message) ?? "Codex RPC 返回错误";
      if (errorObj.code === 401 || isRpcAuthError(rawMsg)) {
        finish({
          status: "unauthenticated",
          windows: [],
          error: "Codex 登录已过期，请重新登录",
        });
      } else {
        finish({
          status: "error",
          windows: [],
          error: `Codex RPC 错误: ${sanitizeCodexRpcError(rawMsg)}`,
        });
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      buffer += chunk.toString("utf8");
      if (Buffer.byteLength(buffer, "utf8") > RPC_MAX_STDOUT_BUFFER_BYTES) {
        finish({ status: "error", windows: [], error: "Codex RPC 输出超出限制" });
        return;
      }
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (!line) continue;
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isRecord(message) || message.id == null) continue;

        if (message.id === initId) {
          if (isRecord(message.error)) {
            handleRpcError(message.error);
            return;
          }
          armDeadline(RPC_READ_TIMEOUT_MS);
          try {
            sendNotification("initialized");
            rateLimitsId = sendRpc("account/rateLimits/read");
          } catch {
            finish({ status: "error", windows: [], error: "Codex RPC 写入失败" });
          }
          continue;
        }

        if (rateLimitsId !== undefined && message.id === rateLimitsId) {
          if (isRecord(message.error)) {
            handleRpcError(message.error);
            return;
          }
          finish(parseCodexRpcRateLimits(message.result));
          return;
        }
      }
    });

    child.on("error", () => {
      finish(undefined);
    });

    child.on("close", () => {
      if (isRpcAuthError(stderr)) {
        finish({
          status: "unauthenticated",
          windows: [],
          error: "Codex 登录已过期，请重新登录",
        });
      } else {
        finish(undefined);
      }
    });

    try {
      initId = sendRpc("initialize", { clientInfo: { name: "moshi-hub", version: "1.0.0" } });
    } catch {
      finish(undefined);
    }
  });
}

export function createCodexRateLimitProvider(
  options: CodexProviderOptions = {},
): RateLimitProvider {
  const now = options.now ?? (() => new Date());
  const rpcProbe = options.readViaRpc ?? (options.probeLocalCli ? fetchCodexRateLimitsViaRpc : undefined);

  return {
    id: "codex",
    async fetch(fetchOptions?: RateLimitFetchOptions): Promise<ProviderQuotaSnapshot> {
      const currentTime = now();
      const updatedAt = currentTime.toISOString();
      const signal = fetchOptions?.signal;
      signal?.throwIfAborted();
      const env = options.env ? await options.env(fetchOptions?.accountId) : process.env;
      const effectiveHome = env.HOME?.trim() || homedir();
      const codexHome = options.codexHome || env.CODEX_HOME?.trim() || join(effectiveHome, ".codex");

      signal?.throwIfAborted();
      const live = rpcProbe ? await rpcProbe({ codexHome, env, signal }).catch(() => undefined) : undefined;
      signal?.throwIfAborted();
      // A previous session's quota cannot establish that this account is still signed in.
      if (live?.status === "unauthenticated") {
        return {
          provider: "codex",
          ...(live.plan ? { plan: live.plan } : {}),
          status: "unauthenticated",
          windows: [],
          updatedAt,
          error: live.error ?? "Codex 登录已过期，请重新登录",
        };
      }

      const credits = live?.resetCredits;
      const resetCreditField = credits ? {
        rateLimitResetCredits: { availableCount: credits.availableCount, supportsConsume: false },
      } : {};

      if (live?.status === "ok" && live.windows.length > 0) {
        return {
          provider: "codex",
          status: "ok",
          windows: live.windows,
          updatedAt,
          ...(live.plan ? { plan: live.plan } : {}),
          ...(live.note ? { note: live.note } : {}),
          ...(live.noteEn ? { noteEn: live.noteEn } : {}),
          ...resetCreditField,
        };
      }

      const { latest } = await findLatestCodexRateLimits(codexHome);
      const plan = latest?.plan ?? live?.plan;
      const activeWindows = latest?.windows.filter((window) => {
        if (!window.resetsAt) return true;
        const resetMs = Date.parse(window.resetsAt);
        return !Number.isFinite(resetMs) || resetMs > currentTime.getTime();
      }) ?? [];

      if (activeWindows.length > 0) {
        return {
          provider: "codex",
          ...(plan ? { plan } : {}),
          status: "ok",
          windows: activeWindows,
          updatedAt: latest?.recordedAt ?? updatedAt,
          ...resetCreditField,
          ...formatCodexNotes(credits),
        };
      }

      if (!latest && live?.status === "error" && live.error) {
        return {
          provider: "codex",
          ...(plan ? { plan } : {}),
          status: "error",
          windows: [],
          updatedAt,
          error: live.error,
        };
      }

      return {
        provider: "codex",
        ...(plan ? { plan } : {}),
        status: "unavailable",
        windows: [],
        updatedAt: latest?.recordedAt ?? updatedAt,
        error: latest ? "最近一次 Codex 配额窗口已重置，下次使用后将自动更新" : "暂无 Codex 额度记录",
        ...resetCreditField,
        ...formatCodexNotes(credits),
      };
    },
  };
}
