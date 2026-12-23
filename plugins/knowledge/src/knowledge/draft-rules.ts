// Configurable rules for skipping automated patrol/bot sessions and deduplicating pending drafts.

import type { KnowledgeHost } from "../host-api";
import type { SessionSummary } from "../raw-api";

export const DRAFT_RULES_KEY = "knowledge.draftRules";
export const DRAFT_STATS_KEY = "knowledge.draftStats";

export interface DraftFilterRules {
  autoDraftEnabled: boolean;
  filterHarnessNoise: boolean;
  skipBotSessions: boolean;
  mergePendingDuplicates: boolean;
  ignorePathPatterns: string[];
  ignoreTitlePrefixes: string[];
}

export interface DraftStats {
  skippedBots: number;
  skippedNoise: number;
  mergedDuplicates: number;
  updatedAt: number;
}

export const DEFAULT_DRAFT_RULES: DraftFilterRules = {
  autoDraftEnabled: true,
  filterHarnessNoise: true,
  skipBotSessions: true,
  mergePendingDuplicates: true,
  ignorePathPatterns: ["/.orca/bots/", "/.moshi/bots/"],
  ignoreTitlePrefixes: ["Look around"],
};

export const EMPTY_DRAFT_STATS: DraftStats = {
  skippedBots: 0,
  skippedNoise: 0,
  mergedDuplicates: 0,
  updatedAt: 0,
};

function cleanPatterns(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().slice(0, 200);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= 30) break;
  }
  return out;
}

export function normalizeDraftRules(input: unknown): DraftFilterRules {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      autoDraftEnabled: DEFAULT_DRAFT_RULES.autoDraftEnabled,
      filterHarnessNoise: DEFAULT_DRAFT_RULES.filterHarnessNoise,
      skipBotSessions: DEFAULT_DRAFT_RULES.skipBotSessions,
      mergePendingDuplicates: DEFAULT_DRAFT_RULES.mergePendingDuplicates,
      ignorePathPatterns: [...DEFAULT_DRAFT_RULES.ignorePathPatterns],
      ignoreTitlePrefixes: [...DEFAULT_DRAFT_RULES.ignoreTitlePrefixes],
    };
  }
  const record = input as Record<string, unknown>;
  return {
    autoDraftEnabled: typeof record.autoDraftEnabled === "boolean" ? record.autoDraftEnabled : DEFAULT_DRAFT_RULES.autoDraftEnabled,
    filterHarnessNoise: typeof record.filterHarnessNoise === "boolean" ? record.filterHarnessNoise : DEFAULT_DRAFT_RULES.filterHarnessNoise,
    skipBotSessions: typeof record.skipBotSessions === "boolean" ? record.skipBotSessions : DEFAULT_DRAFT_RULES.skipBotSessions,
    mergePendingDuplicates: typeof record.mergePendingDuplicates === "boolean" ? record.mergePendingDuplicates : DEFAULT_DRAFT_RULES.mergePendingDuplicates,
    ignorePathPatterns: cleanPatterns(record.ignorePathPatterns, DEFAULT_DRAFT_RULES.ignorePathPatterns),
    ignoreTitlePrefixes: cleanPatterns(record.ignoreTitlePrefixes, DEFAULT_DRAFT_RULES.ignoreTitlePrefixes),
  };
}

function normalizePath(value: string): string {
  const normalized = value.replace(/\\/gu, "/").toLowerCase();
  return normalized.endsWith("/") ? normalized : `${normalized}/`;
}

/** Returns true when a session matches the configured automated bot/patrol ignore rules. */
export function isIgnoredBotSession(
  summary: Pick<SessionSummary, "title" | "cwd" | "project">,
  rules: DraftFilterRules,
): boolean {
  if (!rules.skipBotSessions) return false;
  const paths = [summary.cwd, summary.project].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  if (paths.length > 0 && rules.ignorePathPatterns.length > 0) {
    for (const rawPath of paths) {
      const normalized = normalizePath(rawPath);
      for (const pattern of rules.ignorePathPatterns) {
        const needle = pattern.replace(/\\/gu, "/").toLowerCase();
        if (!needle) continue;
        if (normalized.includes(needle)) return true;
        if (needle.endsWith("/") && normalized.includes(needle.slice(0, -1))) return true;
      }
    }
  }
  const title = summary.title.trim().toLowerCase();
  if (title && rules.ignoreTitlePrefixes.length > 0) {
    for (const prefix of rules.ignoreTitlePrefixes) {
      const needle = prefix.trim().toLowerCase();
      if (needle && title.startsWith(needle)) return true;
    }
  }
  return false;
}

export async function loadDraftRules(host: Pick<KnowledgeHost, "storage">): Promise<DraftFilterRules> {
  try {
    return normalizeDraftRules(await host.storage.get(DRAFT_RULES_KEY));
  } catch {
    return normalizeDraftRules(undefined);
  }
}

export async function saveDraftRules(host: Pick<KnowledgeHost, "storage">, input: unknown): Promise<DraftFilterRules> {
  const rules = normalizeDraftRules(input);
  await host.storage.set(DRAFT_RULES_KEY, rules);
  return rules;
}

export async function loadDraftStats(host: Pick<KnowledgeHost, "storage">): Promise<DraftStats> {
  try {
    const raw = await host.storage.get<Partial<DraftStats>>(DRAFT_STATS_KEY);
    return {
      skippedBots: typeof raw?.skippedBots === "number" && Number.isFinite(raw.skippedBots) && raw.skippedBots >= 0 ? Math.floor(raw.skippedBots) : 0,
      skippedNoise: typeof raw?.skippedNoise === "number" && Number.isFinite(raw.skippedNoise) && raw.skippedNoise >= 0 ? Math.floor(raw.skippedNoise) : 0,
      mergedDuplicates: typeof raw?.mergedDuplicates === "number" && Number.isFinite(raw.mergedDuplicates) && raw.mergedDuplicates >= 0 ? Math.floor(raw.mergedDuplicates) : 0,
      updatedAt: typeof raw?.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    };
  } catch {
    return { ...EMPTY_DRAFT_STATS };
  }
}

const statQueues = new WeakMap<object, Promise<unknown>>();

export async function recordDraftStat(
  host: Pick<KnowledgeHost, "storage">,
  kind: "skippedBot" | "skippedNoise" | "mergedDuplicate",
): Promise<DraftStats> {
  const prev = statQueues.get(host.storage) ?? Promise.resolve();
  const run = prev.then(async () => {
    const stats = await loadDraftStats(host);
    const next: DraftStats = {
      skippedBots: stats.skippedBots + (kind === "skippedBot" ? 1 : 0),
      skippedNoise: stats.skippedNoise + (kind === "skippedNoise" ? 1 : 0),
      mergedDuplicates: stats.mergedDuplicates + (kind === "mergedDuplicate" ? 1 : 0),
      updatedAt: Date.now(),
    };
    await host.storage.set(DRAFT_STATS_KEY, next).catch(() => undefined);
    return next;
  });
  statQueues.set(host.storage, run.catch(() => undefined));
  return run;
}
