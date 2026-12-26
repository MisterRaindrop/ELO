import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MeasuredDatabase } from "../health/measured-database";
import type { Language } from "../../shared/contracts";
import { localized } from "./language";
import { AUTOPILOT_SCHEMA_SQL } from "./schema";

type AutopilotMigration = string | ((db: DatabaseSync) => void);

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((row) => row.name === column);
}

const autopilotMigrations: readonly AutopilotMigration[] = [
  // v1: Clean Autopilot IDE schema (projects, forges, loops, runs, events, findings, decisions, approvals, comments, subworkers, settings).
  AUTOPILOT_SCHEMA_SQL,
  // v2: Persist per-run verify_commands_json and cross_review_enabled overrides on autopilot_runs.
  (db) => {
    if (!hasColumn(db, "autopilot_runs", "verify_commands_json")) {
      db.exec("ALTER TABLE autopilot_runs ADD COLUMN verify_commands_json TEXT");
    }
    if (!hasColumn(db, "autopilot_runs", "cross_review_enabled")) {
      db.exec(
        "ALTER TABLE autopilot_runs ADD COLUMN cross_review_enabled INTEGER CHECK (cross_review_enabled IS NULL OR cross_review_enabled IN (0, 1))",
      );
    }
  },
];

export const autopilotSchemaVersion = autopilotMigrations.length;

/** Dedicated SQLite database (`moshi-autopilot.sqlite`) for Autopilot IDE without legacy Bot migration baggage. */
export class AutopilotDatabase {
  readonly db: DatabaseSync;
  private transactionDepth = 0;

  constructor(path: string, language?: Language) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
      closeSync(openSync(path, "a", 0o600));
    }
    this.db = new MeasuredDatabase(path, "autopilot");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    if (path !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA synchronous = NORMAL");
    }
    this.migrate(language);
  }

  transaction<T>(work: () => T): T {
    const depth = this.transactionDepth;
    const savepoint = `moshi_ap_sp_${depth}`;
    this.db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
    this.transactionDepth += 1;
    try {
      const result = work();
      this.db.exec(depth === 0 ? "COMMIT" : `RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      if (depth === 0) this.db.exec("ROLLBACK");
      else this.db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  private migrate(language?: Language): void {
    const row = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    const current = row.user_version;
    if (current > autopilotMigrations.length) {
      throw new Error(localized(language,
        `ELO Autopilot database version ${current} requires a newer version of ELO.`,
        `ELO Autopilot 数据库版本 ${current} 比当前应用新，请升级 ELO。`,
      ));
    }
    for (let version = current; version < autopilotMigrations.length; version += 1) {
      this.transaction(() => {
        const step = autopilotMigrations[version];
        if (typeof step === "string") {
          this.db.exec(step);
        } else {
          step(this.db);
        }
        this.db.exec(`PRAGMA user_version = ${version + 1}`);
      });
    }
  }
}
