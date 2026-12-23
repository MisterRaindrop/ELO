import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  clampPercent,
  type ProviderQuotaSnapshot,
  type QuotaWindow,
} from "../../shared/rate-limits";
import type { RateLimitFetchOptions, RateLimitProvider } from "./types";
import { isRecord, nonEmptyString, normalizeIsoTimestamp, resolveCliBinary } from "./utils";

// Official agy print-mode /usage command (matches Orca's antigravity-usage-command.ts).
// Never pass --disable-slash-commands: agy would then treat /usage as a billed model prompt.
export const ANTIGRAVITY_USAGE_ARGS: readonly string[] = [
  "-p",
  "/usage",
  "--output-format",
  "json",
  "--print-timeout",
  "20s",
];
export const ANTIGRAVITY_VERSION_ARGS: readonly string[] = ["--version"];
export const ANTIGRAVITY_MIN_USAGE_VERSION = "1.1.11";
export const ANTIGRAVITY_PROBE_ENV = { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } as const;
export const ANTIGRAVITY_VERSION_TIMEOUT_MS = 5_000;
export const ANTIGRAVITY_USAGE_TIMEOUT_MS = 30_000;
export const ANTIGRAVITY_USAGE_MAX_OUTPUT_BYTES = 512 * 1024;

const AGY_ERROR_PREFIX = "AGY_ERROR:";
const AGY_MESSAGE_MAX_LENGTH = 160;
const EMAIL_PATTERN = /(^|[\s@])[^\s@]+@[^\s@]+\.[^\s@]+/gu;
const TOKEN_LIKE_PATTERN = /[\w-]{32,}/gu;
const ANSI_CONTROL_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu;

const SIGNED_OUT_PHRASES = [
  "not logged into antigravity",
  "not logged in",
  "not signed in",
  "not authenticated",
  "not-authenticated",
  "unauthenticated",
  "run agy login",
  "please sign in",
  "please log in",
  "sign in to antigravity",
  "no credentials",
  "authentication required",
] as const;

// Latch unsupported CLI installations that run `/usage` as a billed model turn for process lifetime.
const unsupportedUsagePrograms = new Set<string>();

export function resetUnsupportedAntigravityRuntimes(): void {
  unsupportedUsagePrograms.clear();
}

export interface AntigravityWindowRaw {
  usedPercent?: number;
  used_percent?: number;
  remainingPercent?: number;
  remaining_percent?: number;
  resetsAt?: string | number;
  resets_at?: string | number;
}

export interface AntigravityFamilyRaw {
  fiveHour?: AntigravityWindowRaw;
  five_hour?: AntigravityWindowRaw;
  primary?: AntigravityWindowRaw;
  weekly?: AntigravityWindowRaw;
  sevenDay?: AntigravityWindowRaw;
  seven_day?: AntigravityWindowRaw;
  secondary?: AntigravityWindowRaw;
}

export interface AntigravityRawQuota {
  plan?: string;
  gemini?: AntigravityFamilyRaw;
  claudeGpt?: AntigravityFamilyRaw;
  claude_gpt?: AntigravityFamilyRaw;
  claude?: AntigravityFamilyRaw;
  windows?: QuotaWindow[];
}

export interface AntigravityCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  signal?: NodeJS.Signals | null;
}

export interface AntigravityProviderOptions {
  /** Optional pluggable read-only quota adapter for custom/test injection. */
  readQuota?: (options?: RateLimitFetchOptions) => Promise<AntigravityRawQuota | undefined>;
  /** Injectable binary resolver for deterministic unit tests. */
  resolveCommand?: (env: NodeJS.ProcessEnv) => Promise<string | undefined>;
  /** Injectable command runner for deterministic unit tests without spawning `agy`. */
  runCommand?: (input: {
    program: string;
    args: readonly string[];
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    signal?: AbortSignal;
  }) => Promise<AntigravityCommandResult>;
  /** Legacy injectable installation detector (used if resolveCommand is not provided). */
  detectInstalled?: () => Promise<boolean>;
  env?: () => Promise<NodeJS.ProcessEnv> | NodeJS.ProcessEnv;
  now?: () => Date;
}

export interface AntigravityUsageReading {
  windows: QuotaWindow[];
  description?: string;
}

export type AntigravityUsageFailure = {
  kind: "missing-credentials" | "no-subscription" | "rate-limited" | "server";
  signedOut: boolean;
};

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

type ParsedVersion = {
  core: [string, string, string];
  prerelease: string[];
};

function parseVersion(value: string): ParsedVersion | null {
  const normalized = value.trim().replace(/^v/iu, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-.]+))?(?:\+([0-9A-Za-z-.]+))?$/u.exec(normalized);
  if (!match) return null;
  return {
    core: [match[1], match[2], match[3]],
    prerelease: match[4]?.split(".") ?? [],
  };
}

/** Extracts the first valid semver from CLI `--version` output. */
export function parseCliVersion(output: string | null | undefined): string | null {
  if (!output) return null;
  const match = /(?<![\w.-])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?![\w+-]|\.\w)/u.exec(
    output,
  );
  const version = match?.[1];
  return version && parseVersion(version) ? version : null;
}

function compareVersionIdentifiers(left: string, right: string): number {
  const leftNumeric = /^\d+$/u.test(left);
  const rightNumeric = /^\d+$/u.test(right);
  if (leftNumeric && rightNumeric) {
    const leftDigits = left.replace(/^0+(?=\d)/u, "");
    const rightDigits = right.replace(/^0+(?=\d)/u, "");
    return leftDigits.length - rightDigits.length || (leftDigits < rightDigits ? -1 : leftDigits > rightDigits ? 1 : 0);
  }
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left === right ? 0 : left < right ? -1 : 1;
}

/** Returns true when `current` semver is >= `target`. */
export function hasReachedAppVersion(current: string, target: string): boolean {
  const left = parseVersion(current);
  const right = parseVersion(target);
  if (!left || !right) return false;
  for (let i = 0; i < 3; i += 1) {
    const cmp = compareVersionIdentifiers(left.core[i], right.core[i]);
    if (cmp !== 0) return cmp > 0;
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return true;
  if (left.prerelease.length === 0) return true;
  if (right.prerelease.length === 0) return false;
  for (let i = 0; i < Math.max(left.prerelease.length, right.prerelease.length); i += 1) {
    const lp = left.prerelease[i];
    const rp = right.prerelease[i];
    if (lp === undefined) return false;
    if (rp === undefined) return true;
    const cmp = compareVersionIdentifiers(lp, rp);
    if (cmp !== 0) return cmp > 0;
  }
  return true;
}

function shortenGroupName(group: string): string {
  const shortened = group
    .replace(/\s+models$/iu, "")
    .replace(/\s+and\s+/giu, "/")
    .trim();
  return shortened || group;
}

function stripPoolDirectionSuffix(windowName: string | undefined): string {
  return (windowName ?? "").replace(/\s*limit remaining$/iu, "").trim();
}

function mapAgyBucketToWindow(
  raw: Record<string, unknown>,
  groupName: string,
  shortGroup: string,
  siblings: number,
): QuotaWindow | undefined {
  const id = nonEmptyString(raw.id);
  const fraction = raw.remaining_fraction;
  if (!id || typeof fraction !== "number" || !Number.isFinite(fraction)) return undefined;
  // Disabled means unmetered; drawing it as 0% used would invent headroom beside an exhausted pool.
  if (raw.disabled === true) return undefined;

  const usedPercent = clampPercent((1 - fraction) * 100);
  const resetsAt = normalizeIsoTimestamp(raw.reset_time);
  const windowKind = nonEmptyString(raw.window);
  const cleanedWindowName = stripPoolDirectionSuffix(nonEmptyString(raw.name));

  if (windowKind === "5h") {
    return {
      id,
      label: `${shortGroup} 5h`,
      labelEn: `${shortGroup} 5h`,
      detailLabel: `${shortGroup} · 5 小时`,
      detailLabelEn: `${shortGroup} · 5h`,
      usedPercent,
      ...(resetsAt ? { resetsAt } : {}),
      group: groupName,
    };
  }

  if (windowKind === "weekly") {
    return {
      id,
      label: `${shortGroup} 周`,
      labelEn: `${shortGroup} 7d`,
      detailLabel: `${shortGroup} · 每周`,
      detailLabelEn: `${shortGroup} · Weekly`,
      usedPercent,
      ...(resetsAt ? { resetsAt } : {}),
      group: groupName,
    };
  }

  const label = siblings <= 1 || !cleanedWindowName ? shortGroup : `${shortGroup} ${cleanedWindowName}`;
  const detailLabel =
    siblings <= 1 || !cleanedWindowName ? shortGroup : `${shortGroup} · ${cleanedWindowName}`;
  return {
    id,
    label,
    labelEn: label,
    detailLabel,
    detailLabelEn: detailLabel,
    usedPercent,
    ...(resetsAt ? { resetsAt } : {}),
    group: groupName,
  };
}

/** Parses a single JSON print envelope returned by `agy -p /usage --output-format json`. */
export function parseAntigravityUsageEnvelope(value: unknown): AntigravityUsageReading | null {
  if (!isRecord(value)) return null;
  if (nonEmptyString(value.status) !== "SUCCESS") return null;
  const command = value.command;
  if (!isRecord(command) || nonEmptyString(command.name) !== "usage") return null;
  const data = command.data;
  if (!isRecord(data) || !Array.isArray(data.groups)) return null;

  const rawGroups = data.groups.filter((g): g is Record<string, unknown> => isRecord(g) && Boolean(nonEmptyString(g.name)));
  const shortCounts = new Map<string, number>();
  for (const g of rawGroups) {
    const short = shortenGroupName(nonEmptyString(g.name)!);
    shortCounts.set(short, (shortCounts.get(short) ?? 0) + 1);
  }

  const windows: QuotaWindow[] = [];
  for (const group of rawGroups) {
    const groupName = nonEmptyString(group.name)!;
    const candidateShort = shortenGroupName(groupName);
    const shortGroup = (shortCounts.get(candidateShort) ?? 0) > 1 ? groupName : candidateShort;
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    const enabled = buckets.filter(
      (b): b is Record<string, unknown> => isRecord(b) && b.disabled !== true,
    );
    for (const bucket of enabled) {
      const mapped = mapAgyBucketToWindow(bucket, groupName, shortGroup, enabled.length);
      if (mapped) windows.push(mapped);
    }
  }

  if (data.groups.length > 0 && windows.length === 0) {
    return null;
  }

  const description = nonEmptyString(data.description);
  return {
    windows,
    ...(description ? { description } : {}),
  };
}

function findInStdoutEnvelopes<T>(stdout: string, reader: (value: unknown) => T | null): T | null {
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const found = reader(JSON.parse(trimmed));
      if (found !== null) return found;
    } catch {
      continue;
    }
  }
  return null;
}

/** Parses `agy -p /usage --output-format json` stdout (ignoring non-JSON CLI log lines). */
export function parseAntigravityUsageStdout(stdout: string): AntigravityUsageReading | null {
  return findInStdoutEnvelopes(stdout, parseAntigravityUsageEnvelope);
}

/** Reads `agy`'s own error text from a `{"status":"ERROR","error":...}` print envelope. */
export function readAntigravityErrorEnvelope(stdout: string): string | null {
  return findInStdoutEnvelopes(stdout, (value) =>
    isRecord(value) && nonEmptyString(value.status) === "ERROR" ? (nonEmptyString(value.error) ?? null) : null,
  );
}

/** Detects whether `agy` ran `/usage` as a billed model turn instead of a local slash command. */
export function stdoutShowsModelTurn(stdout: string): boolean {
  return (
    findInStdoutEnvelopes(stdout, (value) => {
      if (!isRecord(value)) return null;
      if (typeof value.num_turns === "number" && value.num_turns > 0) return true;
      if (nonEmptyString(value.conversation_id)) return true;
      return null;
    }) !== null
  );
}

/** Detects `agy`'s interactive browser OAuth prompt on stderr. */
export function stderrShowsInteractiveSignIn(stderr: string): boolean {
  return stderr.includes("Authentication required. Please visit the URL");
}

/** Classifies structured `AGY_ERROR:{...}` JSON lines and signed-out prose from agy output. */
export function classifyAntigravityUsageFailure(output: string): AntigravityUsageFailure | null {
  for (const line of output.split("\n")) {
    const idx = line.indexOf(AGY_ERROR_PREFIX);
    if (idx === -1) continue;
    const payload = line.slice(idx + AGY_ERROR_PREFIX.length).trim();
    if (!payload.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(payload);
      if (!isRecord(parsed)) continue;
      const status = typeof parsed.status === "string" ? parsed.status.toUpperCase() : "";
      const code = typeof parsed.error_code === "number" ? parsed.error_code : undefined;
      if (status === "UNAUTHENTICATED" || code === 401) {
        return { kind: "missing-credentials", signedOut: true };
      }
      if (status === "PERMISSION_DENIED" || code === 403) {
        return { kind: "no-subscription", signedOut: false };
      }
      if (status === "RESOURCE_EXHAUSTED" || code === 429) {
        return { kind: "rate-limited", signedOut: false };
      }
      if (code !== undefined && code >= 500 && code < 600) {
        return { kind: "server", signedOut: false };
      }
    } catch {
      continue;
    }
  }

  const lowered = output.toLowerCase();
  if (SIGNED_OUT_PHRASES.some((phrase) => lowered.includes(phrase))) {
    return { kind: "missing-credentials", signedOut: true };
  }
  return null;
}

/** Formats one bounded, redacted line of `agy` error text safe for display. */
export function formatAgyErrorForDisplay(text: string): string | null {
  const cleaned = text
    .replace(ANSI_CONTROL_PATTERN, "")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(EMAIL_PATTERN, "$1[email]")
    .replace(TOKEN_LIKE_PATTERN, "[redacted]");
  if (!cleaned) return null;
  const chars = Array.from(cleaned);
  if (chars.length <= AGY_MESSAGE_MAX_LENGTH) return cleaned;
  return `${chars.slice(0, AGY_MESSAGE_MAX_LENGTH - 1).join("").trimEnd()}…`;
}

function buildFamilyWindows(
  family: unknown,
  config: {
    group: string;
    shortPrefix: string;
    detailPrefix: string;
    detailPrefixEn: string;
    idPrefix: string;
  },
): QuotaWindow[] {
  if (!isRecord(family)) return [];
  const windows: QuotaWindow[] = [];

  const fiveHour = family.fiveHour ?? family.five_hour ?? family.primary;
  const fiveHourUsed = extractUsedPercent(fiveHour);
  if (fiveHourUsed !== undefined && isRecord(fiveHour)) {
    const resetsAt = normalizeIsoTimestamp(fiveHour.resetsAt ?? fiveHour.resets_at);
    windows.push({
      id: `${config.idPrefix}-5h`,
      label: `${config.shortPrefix} 5h`,
      labelEn: `${config.shortPrefix} 5h`,
      detailLabel: `${config.detailPrefix} · 5 小时`,
      detailLabelEn: `${config.detailPrefixEn} · 5h`,
      usedPercent: fiveHourUsed,
      ...(resetsAt ? { resetsAt } : {}),
      group: config.group,
    });
  }

  const weekly = family.weekly ?? family.sevenDay ?? family.seven_day ?? family.secondary;
  const weeklyUsed = extractUsedPercent(weekly);
  if (weeklyUsed !== undefined && isRecord(weekly)) {
    const resetsAt = normalizeIsoTimestamp(weekly.resetsAt ?? weekly.resets_at);
    windows.push({
      id: `${config.idPrefix}-weekly`,
      label: `${config.shortPrefix} 周`,
      labelEn: `${config.shortPrefix} 7d`,
      detailLabel: `${config.detailPrefix} · 每周`,
      detailLabelEn: `${config.detailPrefixEn} · Weekly`,
      usedPercent: weeklyUsed,
      ...(resetsAt ? { resetsAt } : {}),
      group: config.group,
    });
  }

  return windows;
}

/**
 * Pure parser for pluggable Antigravity quota payloads (Gemini 5h/weekly and Claude/GPT 5h/weekly windows).
 */
export function parseAntigravityQuota(raw: unknown): { plan?: string; windows: QuotaWindow[] } {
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

  const windows: QuotaWindow[] = [
    ...buildFamilyWindows(raw.gemini, {
      group: "gemini",
      shortPrefix: "Gemini",
      detailPrefix: "Gemini",
      detailPrefixEn: "Gemini",
      idPrefix: "gemini",
    }),
    ...buildFamilyWindows(raw.claudeGpt ?? raw.claude_gpt ?? raw.claude, {
      group: "claude-gpt",
      shortPrefix: "Claude/GPT",
      detailPrefix: "Claude / GPT",
      detailPrefixEn: "Claude / GPT",
      idPrefix: "claude-gpt",
    }),
  ];

  return { ...(plan ? { plan } : {}), windows };
}

async function resolveDefaultAgyBinary(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const home = env.HOME?.trim() || homedir();
  return resolveCliBinary("agy", env, [join(home, ".antigravity", "bin")]);
}

function runAgyProcess(input: {
  program: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<AntigravityCommandResult> {
  return new Promise<AntigravityCommandResult>((resolve, reject) => {
    if (input.signal?.aborted) {
      resolve({ code: null, stdout: "", stderr: "", timedOut: false, signal: "SIGTERM" });
      return;
    }

    const child = spawn(input.program, [...input.args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: input.env,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const killChild = (): void => {
      if (!child.killed && child.exitCode === null) {
        child.kill("SIGTERM");
        const forceTimer = setTimeout(() => {
          if (child.exitCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore.
            }
          }
        }, 1_000);
        forceTimer.unref?.();
      }
    };

    const finish = (result: AntigravityCommandResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const onAbort = (): void => {
      killChild();
      finish({ code: null, stdout, stderr, timedOut: false, signal: "SIGTERM" });
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
      finish({ code: null, stdout, stderr, timedOut: true, signal: "SIGTERM" });
    }, input.timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < ANTIGRAVITY_USAGE_MAX_OUTPUT_BYTES) {
        stdout += chunk.toString("utf8");
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < ANTIGRAVITY_USAGE_MAX_OUTPUT_BYTES) {
        stderr += chunk.toString("utf8");
      }
      // Abort immediately if agy initiates interactive browser OAuth so we never hang 20s waiting for login.
      if (stderrShowsInteractiveSignIn(stderr)) {
        killChild();
        finish({ code: 1, stdout, stderr, timedOut: false });
      }
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code, sig) => {
      finish({ code, stdout, stderr, timedOut, signal: sig });
    });
  });
}

function deriveAntigravityPlan(description?: string): string | undefined {
  if (!description) return undefined;
  const lower = description.toLowerCase();
  if (lower.includes("ultra")) return "Ultra";
  if (lower.includes("enterprise")) return "Enterprise";
  if (lower.includes("pro")) return "Pro";
  if (lower.includes("free")) return "Free";
  return undefined;
}

export function createAntigravityRateLimitProvider(
  options: AntigravityProviderOptions = {},
): RateLimitProvider {
  const resolveCommand = options.resolveCommand ?? resolveDefaultAgyBinary;
  const runCommand = options.runCommand ?? runAgyProcess;
  const now = options.now ?? (() => new Date());

  return {
    id: "antigravity",
    async fetch(fetchOptions?: RateLimitFetchOptions): Promise<ProviderQuotaSnapshot> {
      const updatedAt = now().toISOString();

      if (options.readQuota) {
        try {
          const raw = await options.readQuota(fetchOptions);
          if (raw) {
            const parsed = parseAntigravityQuota(raw);
            if (parsed.windows.length > 0) {
              return {
                provider: "antigravity",
                ...(parsed.plan ? { plan: parsed.plan } : {}),
                status: "ok",
                windows: parsed.windows,
                updatedAt,
              };
            }
          }
        } catch (error) {
          return {
            provider: "antigravity",
            status: "error",
            windows: [],
            updatedAt,
            error: error instanceof Error && error.message ? error.message : "读取 Antigravity 额度失败",
          };
        }
      }

      if (options.detectInstalled && !options.resolveCommand && !options.runCommand) {
        const installed = await options.detectInstalled().catch(() => false);
        if (!installed) {
          return {
            provider: "antigravity",
            status: "unavailable",
            windows: [],
            updatedAt,
            error: "未检测到 Antigravity CLI (agy)",
          };
        }
      }

      const baseEnv = options.env ? await options.env() : process.env;
      const probeEnv: NodeJS.ProcessEnv = { ...baseEnv, ...ANTIGRAVITY_PROBE_ENV };
      const program = await resolveCommand(probeEnv).catch(() => undefined);
      if (!program) {
        return {
          provider: "antigravity",
          status: "unavailable",
          windows: [],
          updatedAt,
          error: "未检测到 Antigravity CLI (agy)",
        };
      }

      if (unsupportedUsagePrograms.has(program)) {
        return {
          provider: "antigravity",
          status: "unavailable",
          windows: [],
          updatedAt,
          error: `当前 agy CLI 版本不支持 /usage 命令，请升级 agy 至 ${ANTIGRAVITY_MIN_USAGE_VERSION} 或更高版本`,
        };
      }

      try {
        // Step 1: Verify agy version >= 1.1.11 so `/usage` never spends a billed model turn.
        const versionRun = await runCommand({
          program,
          args: ANTIGRAVITY_VERSION_ARGS,
          env: probeEnv,
          timeoutMs: ANTIGRAVITY_VERSION_TIMEOUT_MS,
          signal: fetchOptions?.signal,
        });

        const version =
          versionRun.code === 0 && !versionRun.timedOut && !versionRun.signal
            ? parseCliVersion(versionRun.stdout.trim() ? versionRun.stdout : versionRun.stderr)
            : null;
        if (!version || !hasReachedAppVersion(version, ANTIGRAVITY_MIN_USAGE_VERSION)) {
          return {
            provider: "antigravity",
            status: "unavailable",
            windows: [],
            updatedAt,
            error: version
              ? `需要 agy ${ANTIGRAVITY_MIN_USAGE_VERSION}+ 才能查询额度（当前版本 ${version}），请升级 agy`
              : `无法读取 agy CLI 版本，请升级至 ${ANTIGRAVITY_MIN_USAGE_VERSION} 或更高版本`,
          };
        }

        // Step 2: Run official print-mode `/usage` command.
        const result = await runCommand({
          program,
          args: ANTIGRAVITY_USAGE_ARGS,
          env: probeEnv,
          timeoutMs: ANTIGRAVITY_USAGE_TIMEOUT_MS,
          signal: fetchOptions?.signal,
        });

        const reading = parseAntigravityUsageStdout(result.stdout);

        if (!reading && (result.timedOut || result.code !== 0) && stderrShowsInteractiveSignIn(result.stderr)) {
          return {
            provider: "antigravity",
            status: "unauthenticated",
            windows: [],
            updatedAt,
            error: "未登录 Antigravity，请先在终端运行 agy 完成登录",
          };
        }

        if (result.timedOut) {
          return {
            provider: "antigravity",
            status: "error",
            windows: [],
            updatedAt,
            error: "Antigravity CLI 查询额度超时",
          };
        }

        if (!reading && stdoutShowsModelTurn(result.stdout)) {
          unsupportedUsagePrograms.add(program);
          return {
            provider: "antigravity",
            status: "unavailable",
            windows: [],
            updatedAt,
            error: `当前 agy CLI 将 /usage 当作普通对话执行，已停止自动查询。请升级 agy 至 ${ANTIGRAVITY_MIN_USAGE_VERSION}+`,
          };
        }

        if (!reading) {
          const failure = classifyAntigravityUsageFailure(`${result.stdout}\n${result.stderr}`);
          if (failure?.signedOut) {
            return {
              provider: "antigravity",
              status: "unauthenticated",
              windows: [],
              updatedAt,
              error: "未登录 Antigravity，请先运行 agy 登录账号",
            };
          }
          if (failure?.kind === "rate-limited") {
            return {
              provider: "antigravity",
              status: "error",
              windows: [],
              updatedAt,
              error: "Antigravity API 请求过于频繁 (HTTP 429)",
            };
          }
          if (failure?.kind === "no-subscription") {
            return {
              provider: "antigravity",
              status: "unavailable",
              windows: [],
              updatedAt,
              error: "当前 Antigravity 账号暂无可用配额权限",
            };
          }
          if (failure?.kind === "server") {
            return {
              provider: "antigravity",
              status: "error",
              windows: [],
              updatedAt,
              error: "Antigravity 服务暂时不可用，请稍后重试",
            };
          }
          const agyError = formatAgyErrorForDisplay(readAntigravityErrorEnvelope(result.stdout) ?? "");
          if (agyError) {
            return {
              provider: "antigravity",
              status: "error",
              windows: [],
              updatedAt,
              error: `Antigravity CLI 报错: ${agyError}`,
            };
          }
          const exitDetail = result.code === 0 || result.code === null ? "" : ` (exit ${result.code})`;
          return {
            provider: "antigravity",
            status: "error",
            windows: [],
            updatedAt,
            error: `Antigravity CLI 未返回额度信息${exitDetail}`,
          };
        }

        if (reading.windows.length === 0) {
          return {
            provider: "antigravity",
            status: "unavailable",
            windows: [],
            updatedAt,
            error: "Antigravity 未返回该账号的配额池",
          };
        }

        const plan = deriveAntigravityPlan(reading.description);
        return {
          provider: "antigravity",
          ...(plan ? { plan } : {}),
          status: "ok",
          windows: reading.windows,
          updatedAt,
        };
      } catch (error) {
        return {
          provider: "antigravity",
          status: "error",
          windows: [],
          updatedAt,
          error: error instanceof Error && error.message
            ? `无法启动 Antigravity CLI: ${error.message}`
            : "读取 Antigravity 额度失败",
        };
      }
    },
  };
}
