import type { DatabaseSync } from "node:sqlite";
import { withoutInsertedRole } from "../../shared/bot-soul";

/** One migration only. Later user edits are never silently cleaned on read or save. */
export function cleanInsertedSoulRoles(db: DatabaseSync): void {
  const rows = db.prepare(`SELECT b.id, b.name, b.responsibility, s.text
    FROM bots b JOIN bot_souls s ON s.bot_id = b.id`).all() as Array<{ id: string; name: string; responsibility: string; text: string }>;
  const update = db.prepare("UPDATE bot_souls SET text = ? WHERE bot_id = ?");
  for (const row of rows) {
    const cleaned = withoutInsertedRole(row.text, row.name, row.responsibility);
    if (cleaned !== row.text) update.run(cleaned, row.id);
  }
}
