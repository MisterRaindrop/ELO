// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

export interface SqliteSnapshot {
  databasePath: string;
  cleanup: () => void;
}

interface FileFingerprint {
  exists: boolean;
  size: number;
  mtimeMs: number;
  ino: number;
}

const MAX_STABILITY_ATTEMPTS = 5;

function fingerprint(filePath: string): FileFingerprint {
  try {
    const st = statSync(filePath);
    return { exists: true, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return { exists: false, size: 0, mtimeMs: 0, ino: 0 };
    }
    throw error;
  }
}

function sameFingerprint(a: FileFingerprint, b: FileFingerprint): boolean {
  return a.exists === b.exists && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino;
}

export function isMacPrivacyDenial(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return process.platform === "darwin" && (code === "EPERM" || code === "EACCES");
}

/**
 * Copies a live SQLite database and its optional `-wal` sidecar into a `0700` temp directory.
 * Never copies `-shm` (SQLite rebuilds it safely on open) and verifies before/after file stats
 * across up to 5 attempts to prevent torn WAL snapshots while Chrome or Firefox is running.
 */
export function createStableSqliteSnapshot(
  sourceDatabasePath: string,
  maxAttempts: number = MAX_STABILITY_ATTEMPTS,
): SqliteSnapshot {
  const walSource = `${sourceDatabasePath}-wal`;
  const tempDir = mkdtempSync(join(tmpdir(), "moshi-cookie-snap-"));
  const dbName = basename(sourceDatabasePath) || "Cookies";
  const destDb = join(tempDir, dbName);
  const destWal = `${destDb}-wal`;

  const cleanup = (): void => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  };

  try {
    for (let attempt = 1; attempt <= Math.max(1, maxAttempts); attempt += 1) {
      const dbBefore = fingerprint(sourceDatabasePath);
      if (!dbBefore.exists) {
        const err = new Error(`Database not found: ${sourceDatabasePath}`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      const walBefore = fingerprint(walSource);

      copyFileSync(sourceDatabasePath, destDb);
      if (walBefore.exists) {
        try {
          copyFileSync(walSource, destWal);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (code !== "ENOENT") throw error;
          if (existsSync(destWal)) rmSync(destWal, { force: true });
        }
      } else if (existsSync(destWal)) {
        rmSync(destWal, { force: true });
      }

      const dbAfter = fingerprint(sourceDatabasePath);
      const walAfter = fingerprint(walSource);
      if (sameFingerprint(dbBefore, dbAfter) && sameFingerprint(walBefore, walAfter)) {
        return { databasePath: destDb, cleanup };
      }

      if (attempt === maxAttempts) {
        // Last attempt: return latest copy rather than failing unnecessarily on busy browser.
        return { databasePath: destDb, cleanup };
      }
    }
    return { databasePath: destDb, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
