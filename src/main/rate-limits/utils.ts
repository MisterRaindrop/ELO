import { access, constants } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

const EPOCH_MS_THRESHOLD = 1e12;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Parses epoch seconds, epoch milliseconds, numeric strings, or ISO date strings into epoch ms. */
export function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < EPOCH_MS_THRESHOLD ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric) && numeric > 0) {
        return numeric < EPOCH_MS_THRESHOLD ? numeric * 1000 : numeric;
      }
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/** Normalizes epoch seconds, epoch milliseconds, or date strings into an ISO-8601 UTC timestamp. */
export function normalizeIsoTimestamp(value: unknown): string | undefined {
  const ms = parseTimestampMs(value);
  if (ms === null) return undefined;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Resolves an executable CLI binary across PATH and standard macOS/Linux install locations. */
export async function resolveCliBinary(
  name: string,
  env: NodeJS.ProcessEnv,
  extraDirs: readonly string[] = [],
): Promise<string | undefined> {
  const home = env.HOME?.trim() || homedir();
  const pathDirs = [
    ...(env.PATH ?? "").split(delimiter).filter(Boolean),
    join(home, ".local", "bin"),
    ...extraDirs,
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const dir of new Set(pathDirs)) {
    const candidate = join(dir, name);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue searching candidate directories.
    }
  }
  return undefined;
}
