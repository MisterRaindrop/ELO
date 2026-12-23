// The notification switch must also be available when a login launch has no window. The renderer
// keeps its display setting as before; main remembers the last report in the existing settings KV.
import type { AgentNotificationContext } from "../../shared/activity";
import type { CoreDatabase } from "../core/database";

export type AgentNotificationPreferences = Pick<AgentNotificationContext, "enabled" | "language">;
const KEY = "activity.agent-notifications";

export class AgentNotificationPreferencesStore {
  constructor(private readonly database: CoreDatabase) {}

  get(): AgentNotificationPreferences {
    const row = this.database.db.prepare("SELECT value FROM settings WHERE key = ?").get(KEY) as { value: string } | undefined;
    let saved: Partial<AgentNotificationPreferences> | undefined;
    try { saved = row ? JSON.parse(row.value) : undefined; } catch { /* Fall back to the defaults. */ }
    return { enabled: saved?.enabled !== false, language: saved?.language === "en" ? "en" : "zh-CN" };
  }

  save(context: AgentNotificationContext): void {
    const next = { enabled: context.enabled, language: context.language };
    const previous = this.get();
    if (next.enabled === previous.enabled && next.language === previous.language) return;
    this.database.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(KEY, JSON.stringify(next));
  }
}
