import { execFile } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DEFAULT_SQLITE_TIMEOUT_MS = 5_000;
const MAX_SQLITE_BUFFER_BYTES = 512 * 1024;

export type SqliteQueryOutcome =
  | { status: "ok"; rows: Array<Record<string, unknown>> }
  | { status: "missing" }
  | { status: "error"; error: string };

function isEnoent(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT",
  );
}

/**
 * Executes a read-only SQLite SELECT query without native addons.
 * Prefers macOS/system `sqlite3 -readonly -json` (out-of-process so large WALs never block Electron main),
 * and falls back to Node's built-in `node:sqlite` (`DatabaseSync`) when `sqlite3` CLI is unavailable.
 */
export async function querySqliteReadOnly(
  dbPath: string,
  sql: string,
  timeoutMs = DEFAULT_SQLITE_TIMEOUT_MS,
): Promise<SqliteQueryOutcome> {
  try {
    await access(dbPath, constants.R_OK);
  } catch {
    return { status: "missing" };
  }

  try {
    const { stdout } = await execFileAsync(
      "sqlite3",
      ["-readonly", "-cmd", ".timeout 500", "-json", dbPath, sql],
      {
        timeout: timeoutMs,
        encoding: "utf8",
        maxBuffer: MAX_SQLITE_BUFFER_BYTES,
      },
    );
    const trimmed = stdout.trim();
    if (!trimmed) {
      return { status: "ok", rows: [] };
    }
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      return { status: "error", error: "Unexpected sqlite3 JSON output" };
    }
    const rows = parsed.filter(
      (entry): entry is Record<string, unknown> =>
        typeof entry === "object" && entry !== null && !Array.isArray(entry),
    );
    return { status: "ok", rows };
  } catch (cliError) {
    if (!isEnoent(cliError)) {
      // Fallback to node:sqlite only if sqlite3 CLI itself failed to launch or rejected flags.
      const fallback = await queryViaNodeSqlite(dbPath, sql);
      if (fallback) return fallback;
      return {
        status: "error",
        error: cliError instanceof Error ? cliError.message : "SQLite query failed",
      };
    }

    const fallback = await queryViaNodeSqlite(dbPath, sql);
    if (fallback) return fallback;
    return { status: "error", error: "sqlite3 CLI and node:sqlite are unavailable" };
  }
}

async function queryViaNodeSqlite(
  dbPath: string,
  sql: string,
): Promise<SqliteQueryOutcome | undefined> {
  try {
    // Dynamic import keeps compilation compatible across Node/Electron versions.
    const modName = "node:sqlite";
    const sqlite = (await import(/* @vite-ignore */ modName)) as {
      DatabaseSync?: new (
        path: string,
        options?: { readOnly?: boolean; timeout?: number },
      ) => {
        prepare(query: string): { all(): unknown[] };
        close(): void;
      };
    };
    if (typeof sqlite.DatabaseSync !== "function") return undefined;
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 500 });
    try {
      const rawRows = db.prepare(sql).all();
      const rows = rawRows.filter(
        (entry): entry is Record<string, unknown> =>
          typeof entry === "object" && entry !== null && !Array.isArray(entry),
      );
      return { status: "ok", rows };
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}
