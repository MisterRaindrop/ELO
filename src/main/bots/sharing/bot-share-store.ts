// Where each imported Bot came from, and the package files each Bot was exported to, in the Core
// database. Only names, places and counts: never the package's content.
import { randomUUID } from "node:crypto";
import type { BotExportRecord, BotSharedFrom } from "../../../shared/bot-package";
import type { CoreDatabase } from "../../core/database";

interface SharedFromRow {
  bot_id: string;
  source: BotSharedFrom["source"];
  name: string;
  place: string;
  shared_by: string | null;
  exported_at: string | null;
  imported_at: string;
}

interface ExportRow {
  id: string;
  bot_id: string;
  file_name: string;
  parts_json: string;
  bytes: number;
  at: string;
}

/** How many export records each Bot keeps. */
const EXPORTS_KEPT = 20;

export class BotShareStore {
  constructor(private readonly core: CoreDatabase, private readonly now: () => Date = () => new Date()) {}

  sharedFrom(botId: string): BotSharedFrom | null {
    const row = this.core.db.prepare("SELECT * FROM bot_shared_from WHERE bot_id = ?").get(botId) as unknown as SharedFromRow | undefined;
    return row ? toSharedFrom(row) : null;
  }

  /** Every imported Bot's origin, for finding the Bot an earlier import made. */
  allSharedFrom(): BotSharedFrom[] {
    return (this.core.db.prepare("SELECT * FROM bot_shared_from ORDER BY imported_at").all() as unknown as SharedFromRow[]).map(toSharedFrom);
  }

  recordImport(from: Omit<BotSharedFrom, "importedAt">): BotSharedFrom {
    const at = this.now().toISOString();
    this.core.db.prepare(`
      INSERT INTO bot_shared_from (bot_id, source, name, place, shared_by, exported_at, imported_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(bot_id) DO UPDATE SET source = excluded.source, name = excluded.name, place = excluded.place,
        shared_by = excluded.shared_by, exported_at = excluded.exported_at, imported_at = excluded.imported_at
    `).run(from.botId, from.source, from.name.slice(0, 200), from.place.slice(0, 1024), from.sharedBy?.slice(0, 80) ?? null, from.exportedAt ?? null, at);
    return this.sharedFrom(from.botId)!;
  }

  exports(botId: string, limit = EXPORTS_KEPT): BotExportRecord[] {
    return (this.core.db.prepare("SELECT * FROM bot_exports WHERE bot_id = ? ORDER BY at DESC, rowid DESC LIMIT ?").all(botId, limit) as unknown as ExportRow[]).map(toExport);
  }

  recordExport(input: Omit<BotExportRecord, "id" | "at">): BotExportRecord {
    const id = randomUUID();
    const at = this.now().toISOString();
    this.core.transaction(() => {
      this.core.db.prepare("INSERT INTO bot_exports (id, bot_id, file_name, parts_json, bytes, at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, input.botId, input.fileName.slice(0, 255), JSON.stringify(input.parts), input.bytes, at);
      this.core.db.prepare(`DELETE FROM bot_exports WHERE bot_id = ? AND id NOT IN (
        SELECT id FROM bot_exports WHERE bot_id = ? ORDER BY at DESC, rowid DESC LIMIT ?)`).run(input.botId, input.botId, EXPORTS_KEPT);
    });
    return { ...input, id, at };
  }
}

function toSharedFrom(row: SharedFromRow): BotSharedFrom {
  return {
    botId: row.bot_id, source: row.source, name: row.name, place: row.place,
    ...(row.shared_by ? { sharedBy: row.shared_by } : {}),
    ...(row.exported_at ? { exportedAt: row.exported_at } : {}),
    importedAt: row.imported_at,
  };
}

function toExport(row: ExportRow): BotExportRecord {
  let parts: BotExportRecord["parts"] = { skills: 0, memory: 0, schedules: 0, avatar: false, hosts: false };
  try {
    parts = { ...parts, ...(JSON.parse(row.parts_json) as Partial<BotExportRecord["parts"]>) };
  } catch { /* an unreadable row keeps empty counts */ }
  return { id: row.id, botId: row.bot_id, fileName: row.file_name, parts, bytes: row.bytes, at: row.at };
}
