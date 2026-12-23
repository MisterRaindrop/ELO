import type { CoreDatabase } from "../../core/database";

export enum BotRuntimeSwitchKey {
  Leases = "bot.runtime.leases",
  CheckoutWriters = "bot.runtime.checkoutWriters",
  StrictFifo = "bot.runtime.strictFifo",
  TurnSecurityContext = "bot.runtime.turnSecurityContext",
  ScheduleBreaker = "bot.runtime.scheduleBreaker",
  CapabilitySwitching = "bot.runtime.capabilitySwitching",
}

type SwitchKey = `${BotRuntimeSwitchKey}`;
export type BotRuntimeSwitchSnapshot = Record<SwitchKey, boolean>;

// All RFC 0004 runtime safeguards are rolled out and enabled by default; each switch can be
// toggled off in Settings or via MOSHI_BOT_SWITCH_*=0 for targeted rollback.
const defaults: BotRuntimeSwitchSnapshot = {
  [BotRuntimeSwitchKey.Leases]: true,
  [BotRuntimeSwitchKey.CheckoutWriters]: true,
  [BotRuntimeSwitchKey.StrictFifo]: true,
  [BotRuntimeSwitchKey.TurnSecurityContext]: true,
  [BotRuntimeSwitchKey.ScheduleBreaker]: true,
  [BotRuntimeSwitchKey.CapabilitySwitching]: true,
};

function parseSwitch(value: unknown): boolean | undefined {
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "1": case "true": case "on": case "yes": return true;
    case "0": case "false": case "off": case "no": return false;
    default: return undefined;
  }
}

export class BotRuntimeSwitches {
  private readonly hasUpdatedAt: boolean;

  constructor(private readonly core: CoreDatabase) {
    // The original Core settings table only has key and value.
    this.hasUpdatedAt = core.db.prepare("PRAGMA table_info(settings)").all().some((column) => column.name === "updated_at");
  }

  /** e.g. MOSHI_BOT_SWITCH_STRICT_FIFO=0 overrides the stored value without rewriting it. */
  isEnabled(key: SwitchKey): boolean {
    const name = key.slice("bot.runtime.".length).replace(/([a-z])([A-Z])/gu, "$1_$2").toUpperCase();
    const override = parseSwitch(process.env[`MOSHI_BOT_SWITCH_${name}`]);
    if (override !== undefined) return override;
    const row = this.core.db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
    return parseSwitch(row?.value) ?? defaults[key];
  }

  set(key: SwitchKey, enabled: boolean): void {
    const value = JSON.stringify(enabled);
    if (this.hasUpdatedAt) {
      this.core.db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
        .run(key, value, new Date().toISOString());
    } else {
      this.core.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(key, value);
    }
  }

  snapshot(): BotRuntimeSwitchSnapshot {
    const result = { ...defaults };
    for (const key of Object.values(BotRuntimeSwitchKey)) result[key] = this.isEnabled(key);
    return result;
  }
}
