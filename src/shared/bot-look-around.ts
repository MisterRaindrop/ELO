// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Look around (四处看看): a few times a day a Bot checks its open items, the board tasks and the Agent
// sessions linked to its chats, and speaks up in its chat only when something changed since it last
// looked. The setting lives with the Bot; absent means off, so no Bot starts looking on its own.

export const LOOK_AROUND_EVERY_CHOICES = ["every-4h", "every-2h", "twice-daily", "mornings"] as const;
export type LookAroundEvery = (typeof LOOK_AROUND_EVERY_CHOICES)[number];

/** Local hours each preset looks at; nothing runs at night. */
export const LOOK_AROUND_EVERY: Record<LookAroundEvery, readonly number[]> = {
  "every-4h": [8, 12, 16, 20],
  "every-2h": [8, 10, 12, 14, 16, 18, 20],
  "twice-daily": [8, 13],
  mornings: [8],
};

export const LOOK_AROUND_FOCUS_MAX_LENGTH = 500;

export type BotLookAround = {
  on: boolean;
  every: LookAroundEvery;
  weekdaysOnly: boolean;
  /** What to look for, in the user's words; empty means anything that changed. */
  focus: string;
  /** When it was last turned on (ms); a slot before it is never caught up. */
  since?: number;
};

export const LOOK_AROUND_DEFAULTS: BotLookAround = { on: false, every: "every-4h", weekdaysOnly: true, focus: "" };

/** A saved or sent setting, any missing or unknown field at its default. */
export function normalizeLookAround(value: unknown): BotLookAround {
  const saved = typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const every = LOOK_AROUND_EVERY_CHOICES.find((choice) => choice === saved.every) ?? LOOK_AROUND_DEFAULTS.every;
  const focus = typeof saved.focus === "string" ? saved.focus.trim().slice(0, LOOK_AROUND_FOCUS_MAX_LENGTH) : "";
  const since = typeof saved.since === "number" && Number.isFinite(saved.since) ? saved.since : undefined;
  return {
    on: saved.on === true,
    every,
    weekdaysOnly: saved.weekdaysOnly !== false,
    focus,
    ...(since !== undefined ? { since } : {}),
  };
}

/** Only the fields an edit names change, so two quick edits never undo each other. Turning it on stamps when. */
export function patchLookAround(setting: BotLookAround, patch: Partial<Omit<BotLookAround, "since">>, now: number): BotLookAround {
  const on = patch.on ?? setting.on;
  const since = on && !setting.on ? now : setting.since;
  return normalizeLookAround({
    on,
    every: patch.every ?? setting.every,
    weekdaysOnly: patch.weekdaysOnly ?? setting.weekdaysOnly,
    focus: patch.focus ?? setting.focus,
    ...(since !== undefined ? { since } : {}),
  });
}

function atHour(day: number, hour: number): number {
  const date = new Date(day);
  date.setHours(hour, 0, 0, 0);
  return date.getTime();
}

function startOfLocalDay(at: number): number {
  return atHour(at, 0);
}

function addDays(day: number, days: number): number {
  const date = new Date(day);
  date.setDate(date.getDate() + days);
  return date.getTime();
}

function weekday(at: number): boolean {
  const day = new Date(at).getDay();
  return day !== 0 && day !== 6;
}

/** Today's slots up to `now` (local wall clock), newest last; none on a weekend when weekdays only. */
function slotsToday(setting: Pick<BotLookAround, "every" | "weekdaysOnly">, now: number): number[] {
  if (setting.weekdaysOnly && !weekday(now)) return [];
  const day = startOfLocalDay(now);
  return LOOK_AROUND_EVERY[setting.every].map((hour) => atHour(day, hour)).filter((slot) => slot <= now);
}

/**
 * The slot due now, or null: none today yet, already looked at, before it was turned on, or from an
 * earlier day (a slot the Mac slept through is caught up the same day only).
 */
export function lookAroundDueAt(setting: BotLookAround, lastSlot: number, now: number): number | null {
  if (!setting.on) return null;
  const slot = slotsToday(setting, now).at(-1);
  if (slot === undefined || slot <= lastSlot || slot < (setting.since ?? 0)) return null;
  return slot;
}

/** When the next look starts; undefined while it is off. */
export function lookAroundNextAt(setting: BotLookAround, lastSlot: number, now: number): number | undefined {
  if (!setting.on) return undefined;
  const due = lookAroundDueAt(setting, lastSlot, now);
  if (due !== null) return now;
  for (let offset = 0; offset < 8; offset += 1) {
    const day = startOfLocalDay(addDays(now, offset));
    if (setting.weekdaysOnly && !weekday(day)) continue;
    const next = LOOK_AROUND_EVERY[setting.every].map((hour) => atHour(day, hour)).find((slot) => slot > now);
    if (next !== undefined) return next;
  }
  return undefined;
}

/** A look's trigger: its hour came, or the user asked for it now. */
export type LookAroundTrigger = "schedule" | "manual";

/** One look, as the activity list and its history show it. */
export type LookAroundRun = {
  id: string;
  trigger: LookAroundTrigger;
  startedAt: number;
  endedAt?: number;
  /** How many things changed since the look before it. */
  changes: number;
  /** It told the Bot, which then speaks up in its chat. */
  posted: boolean;
  /** The first look only notes how things stand, to compare the next one with. */
  baseline?: true;
  /** What changed, one line each (kept short). */
  lines: string[];
  conversationId?: string;
  error?: string;
};

/** A Bot's look-around for its panel: the setting, when it last and next looks, and its recent looks. */
export type LookAroundView = {
  setting: BotLookAround;
  lastLookedAt?: number;
  nextAt?: number;
  running: boolean;
  runs: LookAroundRun[];
};

/** Each preset as the settings and the activity list say it. */
export function lookAroundEveryLabel(every: LookAroundEvery, language: "zh-CN" | "en" = "zh-CN"): string {
  const zh: Record<LookAroundEvery, string> = {
    "every-4h": "每 4 小时（8 点到 20 点）",
    "every-2h": "每 2 小时（8 点到 20 点）",
    "twice-daily": "每天两次（8 点和 13 点）",
    mornings: "每天早上 8 点",
  };
  const en: Record<LookAroundEvery, string> = {
    "every-4h": "Every 4 hours, 8 AM to 8 PM",
    "every-2h": "Every 2 hours, 8 AM to 8 PM",
    "twice-daily": "Twice a day, 8 AM and 1 PM",
    mornings: "Each morning at 8 AM",
  };
  return (language === "en" ? en : zh)[every];
}
