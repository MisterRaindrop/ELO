import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ActivityNotificationKind } from "../../shared/activity";
import { writeMobileFile } from "./mobile-persistence";

export interface MobileNotificationPrefs {
  notifyApproval: boolean;
  notifyCompleted: boolean;
  notifyLongCommand: boolean;
  notifyBell: boolean;
  quietHoursEnabled: boolean;
  quietStartMinutes: number;
  quietEndMinutes: number;
  allowApprovalsDuringQuietHours: boolean;
}

const preferenceByKind = {
  approval: "notifyApproval",
  completed: "notifyCompleted",
  "long-command": "notifyLongCommand",
  bell: "notifyBell",
} as const;

export type MobileNotificationKind = ActivityNotificationKind;

function minuteOfDay(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < 1440 ? value : fallback;
}

export function normalizeMobileNotificationPrefs(raw: unknown): MobileNotificationPrefs {
  const value = raw && typeof raw === "object" && !Array.isArray(raw)
    ? raw as Partial<Record<keyof MobileNotificationPrefs, unknown>>
    : {};
  return {
    notifyApproval: value.notifyApproval !== false,
    notifyCompleted: value.notifyCompleted !== false,
    notifyLongCommand: value.notifyLongCommand !== false,
    notifyBell: value.notifyBell === true,
    quietHoursEnabled: value.quietHoursEnabled === true,
    quietStartMinutes: minuteOfDay(value.quietStartMinutes, 1380),
    quietEndMinutes: minuteOfDay(value.quietEndMinutes, 480),
    allowApprovalsDuringQuietHours: value.allowApprovalsDuringQuietHours !== false,
  };
}

/** The Mac's local time, with the start included and the end excluded. Equal endpoints are an empty window. */
export function isWithinQuietHours(prefs: MobileNotificationPrefs, date = new Date()): boolean {
  if (!prefs.quietHoursEnabled) return false;
  const { quietStartMinutes: start, quietEndMinutes: end } = prefs;
  const minute = date.getHours() * 60 + date.getMinutes();
  return start <= end ? minute >= start && minute < end : minute >= start || minute < end;
}

export function shouldDeliverMobileNotification(prefs: MobileNotificationPrefs, kind?: MobileNotificationKind, date = new Date()): boolean {
  return (kind === undefined || prefs[preferenceByKind[kind]]) && (!isWithinQuietHours(prefs, date)
    || (kind === "approval" && prefs.allowApprovalsDuringQuietHours));
}

export interface MobileNotificationPrefsSync {
  setLongCommandEnabled?: (enabled: boolean) => void | Promise<void>;
  setBellEnabled?: (enabled: boolean) => void | Promise<void>;
}

export class MobileNotificationPrefsStore {
  private readonly file: string;
  private prefs: MobileNotificationPrefs;
  private writing = Promise.resolve();
  private configured = false;

  constructor(dataDirectory: string, private readonly sync: MobileNotificationPrefsSync = {}) {
    this.file = join(dataDirectory, "mobile-notification-prefs.json");
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.file, "utf8"));
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    this.prefs = normalizeMobileNotificationPrefs(raw);
    this.configured = Boolean(raw && typeof raw === "object" && !Array.isArray(raw));
  }

  get(): MobileNotificationPrefs {
    return { ...this.prefs };
  }

  allowsDesktopNotification(kind?: MobileNotificationKind, localRuleEnabled = true): boolean {
    return this.configured ? shouldDeliverMobileNotification(this.prefs, kind) : localRuleEnabled;
  }

  /** Save the full snapshot sent by the mobile client. */
  save(raw: unknown): Promise<MobileNotificationPrefs> {
    const prefs = normalizeMobileNotificationPrefs(raw);
    const write = this.writing.then(async () => {
      await writeMobileFile(this.file, JSON.stringify(prefs));
      this.prefs = prefs;
      this.configured = true;
      // Run desktop sync after the commit. A caller can retry the save if sync fails.
      await this.sync.setLongCommandEnabled?.(prefs.notifyLongCommand);
      await this.sync.setBellEnabled?.(prefs.notifyBell);
      return { ...prefs };
    });
    this.writing = write.then(() => undefined, () => undefined);
    return write;
  }
}

export function createMobileNotificationPrefsHandlers(store: MobileNotificationPrefsStore) {
  const response = (prefs: MobileNotificationPrefs) => ({ ...prefs, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  return {
    get: () => response(store.get()),
    save: async (raw: unknown) => {
      const prefs = normalizeMobileNotificationPrefs(raw);
      const fields = raw as Partial<MobileNotificationPrefs> | null | undefined;
      const keys = Object.keys(prefs) as Array<keyof MobileNotificationPrefs>;
      if (keys.some((key) => fields?.[key] !== prefs[key])) throw new Error("Invalid notification preferences.");
      return response(await store.save(prefs));
    },
  };
}
