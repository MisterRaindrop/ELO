import { appendFileSync, lstatSync, mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { redactSecretLines } from "../../../shared/bot-text-scan";
import type { CoreDatabase } from "../../core/database";

export type BotRuntimeLogLevel = "debug" | "info" | "warn" | "error";
type Context = Record<string, unknown>;

export interface BotRuntimeLogEntry {
  timestamp: string;
  level: BotRuntimeLogLevel;
  module: string;
  message: string;
  context: Context;
}

export interface BotRuntimeLoggerOptions {
  capacity?: number;
  filePath?: string;
  /** Rotate to a single .1 backup before the next line crosses this threshold. */
  maxFileBytes?: number;
}

const redacted = "[REDACTED]";
const sensitiveKey = /token|secret|password|authorization|pat/iu;

// Capture the redacted record once, before either output can retain a caller's mutable object.
function encode(entry: BotRuntimeLogEntry): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(entry, (key, value: unknown) => {
    if (sensitiveKey.test(key)) return redacted;
    if (typeof value === "string") return redactSecretLines(value, redacted);
    if (typeof value === "bigint") return value.toString();
    if (value && typeof value === "object") {
      if (seen.has(value)) return "[Circular]";
      seen.add(value);
    }
    return value;
  });
}

export class BotRuntimeLogger {
  private readonly capacity: number;
  private readonly maxFileBytes: number;
  private readonly entries: string[] = [];
  private next = 0;

  constructor(private readonly options: BotRuntimeLoggerOptions = {}) {
    this.capacity = options.capacity ?? 500;
    this.maxFileBytes = options.maxFileBytes ?? 5 * 1024 * 1024;
    if (!Number.isSafeInteger(this.capacity) || this.capacity < 1) throw new RangeError("Invalid log capacity");
    if (!Number.isSafeInteger(this.maxFileBytes) || this.maxFileBytes < 1) throw new RangeError("Invalid log file size");
  }

  debug(module: string, message: string, context?: Context): void { this.log("debug", module, message, context); }
  info(module: string, message: string, context?: Context): void { this.log("info", module, message, context); }
  warn(module: string, message: string, context?: Context): void { this.log("warn", module, message, context); }
  error(module: string, message: string, context?: Context): void { this.log("error", module, message, context); }

  log(level: BotRuntimeLogLevel, module: string, message: string, context: Context = {}): void {
    const line = encode({ timestamp: new Date().toISOString(), level, module, message, context });
    this.entries[this.next] = line;
    this.next = (this.next + 1) % this.capacity;

    const path = this.options.filePath;
    if (!path) return;
    try {
      const file = lstatSync(path, { throwIfNoEntry: false });
      if (file && !file.isFile()) return;
      if (!file) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      else if (file.size && file.size + Buffer.byteLength(line) + 1 > this.maxFileBytes) renameSync(path, path + ".1");
      appendFileSync(path, line + "\n", { mode: 0o600 });
    } catch {
      // A full disk or an unavailable log directory must leave the in-memory diagnostics usable.
    }
  }

  /** Oldest first, with no references back into the ring. */
  recent(limit = this.capacity): BotRuntimeLogEntry[] {
    const count = Math.min(this.entries.length, Math.max(0, Math.trunc(limit)));
    const start = this.next + this.capacity - count;
    return Array.from({ length: count }, (_, i) => JSON.parse(this.entries[(start + i) % this.capacity]));
  }
}

function rows(core: CoreDatabase, sql: string) {
  try {
    return core.db.prepare(sql).all();
  } catch (error) {
    // Older profiles can have bot_schedules without the breaker columns.
    if (error instanceof Error && /no such (?:table|column):/iu.test(error.message)) return [];
    throw error;
  }
}

/** Read one SQLite snapshot without CoreDatabase.transaction's immediate writer lock. */
export function exportBotRuntimeDiagnostics(core: CoreDatabase, logger: BotRuntimeLogger) {
  core.db.exec("SAVEPOINT bot_runtime_diagnostics");
  try {
    return readDiagnostics(core, logger);
  } finally {
    core.db.exec("RELEASE bot_runtime_diagnostics");
  }
}

/** Keep prompts, lease nonces and raw model payloads out of desktop exports. */
function readDiagnostics(core: CoreDatabase, logger: BotRuntimeLogger) {
  return {
    generatedAt: new Date().toISOString(),
    runtimeOwners: rows(core, `SELECT profile_key, owner_instance_id, owner_engine, owner_pid, owner_host,
      owner_epoch, acquired_at, updated_at FROM runtime_owners ORDER BY profile_key`),
    checkoutWriters: rows(core, `SELECT host_identity, checkout_root, owner_epoch, writer_turn_id, writer_owner_instance,
      writer_pid, writer_pgid, writer_started_at, fencing_token, acquired_at, updated_at
      FROM checkout_writers ORDER BY updated_at DESC`),
    workspaceLeases: rows(core, `SELECT lease_id, lease_key, owner_kind, owner_id, host_identity, checkout_root,
      creation_generation, current_branch, state, reset_policy, epoch, updated_at
      FROM workspace_leases ORDER BY updated_at DESC`),
    scheduleBreakers: rows(core, `SELECT id, enabled, breaker_state, breaker_epoch, consecutive_run_failures,
      consecutive_preflight_failures, breaker_reason, breaker_alerted_epoch FROM bot_schedules ORDER BY id`)
      .map((row) => {
        if (typeof row.breaker_reason === "string") row.breaker_reason = redactSecretLines(row.breaker_reason, redacted);
        return row;
      }),
    recentTurnRuns: rows(core, `SELECT turn_id, execution_id, session_id, owner_epoch, effective_provider, effective_model,
      acceptance_state, status, pause_reason, writer_pid, writer_pgid, writer_started_at, started_at, finished_at
      FROM turn_runs WHERE status IN ('failed', 'unknown') OR acceptance_state = 'sent_unknown'
      ORDER BY started_at DESC, turn_id DESC LIMIT 50`),
    recentLogs: logger.recent(),
  };
}

export type BotRuntimeDiagnostics = ReturnType<typeof exportBotRuntimeDiagnostics>;
