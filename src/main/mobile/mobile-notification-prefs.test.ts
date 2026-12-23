import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMobileNotificationPrefsHandlers, isWithinQuietHours, MobileNotificationPrefsStore,
  normalizeMobileNotificationPrefs, shouldDeliverMobileNotification,
} from "./mobile-notification-prefs";

const defaults = {
  notifyApproval: true,
  notifyCompleted: true,
  notifyLongCommand: true,
  notifyBell: false,
  quietHoursEnabled: false,
  quietStartMinutes: 1380,
  quietEndMinutes: 480,
  allowApprovalsDuringQuietHours: true,
};

const localTime = (hour: number, minute = 0) => new Date(2026, 11, 12, hour, minute);

describe("mobile notification preferences", () => {
  it("supplies defaults for missing or non-object preferences", () => {
    for (const raw of [undefined, null, "", 1, [], {}]) {
      expect(normalizeMobileNotificationPrefs(raw)).toEqual(defaults);
    }
  });

  it("preserves explicit booleans and minute boundaries and removes unknown fields", () => {
    const custom = {
      notifyApproval: false,
      notifyCompleted: false,
      notifyLongCommand: false,
      notifyBell: true,
      quietHoursEnabled: true,
      quietStartMinutes: 0,
      quietEndMinutes: 1439,
      allowApprovalsDuringQuietHours: false,
    };
    expect(normalizeMobileNotificationPrefs({ ...custom, legacyField: "unused" })).toEqual(custom);
  });

  it("uses field defaults for invalid values without coercing them", () => {
    expect(normalizeMobileNotificationPrefs({
      notifyApproval: 0, notifyCompleted: "false", notifyLongCommand: null, notifyBell: "true",
      quietHoursEnabled: 1, quietStartMinutes: -1, quietEndMinutes: 1440, allowApprovalsDuringQuietHours: [],
    })).toEqual(defaults);
    for (const minute of [12.5, "480", NaN, Infinity, null]) {
      expect(normalizeMobileNotificationPrefs({ quietStartMinutes: minute, quietEndMinutes: minute })).toEqual(defaults);
    }
  });
});

describe("quiet hours", () => {
  const overnight = { ...defaults, quietHoursEnabled: true };
  const sameDay = { ...overnight, quietStartMinutes: 780, quietEndMinutes: 900 };

  it.each([
    [22, 59, false], [23, 0, true], [0, 0, true], [7, 59, true], [8, 0, false], [12, 0, false],
  ])("checks %i:%i against the overnight window", (hour, minute, expected) => {
    expect(isWithinQuietHours(overnight, localTime(hour, minute))).toBe(expected);
  });

  it.each([
    [0, 0, false], [12, 59, false], [13, 0, true], [14, 59, true], [15, 0, false], [23, 59, false],
  ])("checks %i:%i against the same-day window", (hour, minute, expected) => {
    expect(isWithinQuietHours(sameDay, localTime(hour, minute))).toBe(expected);
  });

  it("treats disabled hours and equal endpoints as empty windows", () => {
    expect(isWithinQuietHours(defaults, localTime(23))).toBe(false);
    const empty = { ...overnight, quietEndMinutes: overnight.quietStartMinutes };
    for (const time of [localTime(0), localTime(23), localTime(23, 59)]) {
      expect(isWithinQuietHours(empty, time)).toBe(false);
    }
  });

  it.each([
    ["approval", "notifyApproval", true],
    ["completed", "notifyCompleted", true],
    ["long-command", "notifyLongCommand", true],
    ["bell", "notifyBell", false],
  ] as const)("applies the %s switch before quiet hours", (kind, setting, defaultEnabled) => {
    expect(shouldDeliverMobileNotification(defaults, kind, localTime(23))).toBe(defaultEnabled);
    expect(shouldDeliverMobileNotification({ ...overnight, [setting]: true }, kind, localTime(8))).toBe(true);
    expect(shouldDeliverMobileNotification({ ...overnight, [setting]: true }, kind, localTime(23))).toBe(kind === "approval");
    expect(shouldDeliverMobileNotification({ ...overnight, [setting]: false }, kind, localTime(23))).toBe(false);
    expect(shouldDeliverMobileNotification({ ...overnight, [setting]: false }, kind, localTime(8))).toBe(false);
  });

  it("can silence approvals during quiet hours independently of their daytime setting", () => {
    const prefs = { ...overnight, allowApprovalsDuringQuietHours: false };
    expect(shouldDeliverMobileNotification(prefs, "approval", localTime(23))).toBe(false);
    expect(shouldDeliverMobileNotification(prefs, "approval", localTime(8))).toBe(true);
  });
});

describe("MobileNotificationPrefsStore", () => {
  const filename = "mobile-notification-prefs.json";
  const directories: string[] = [];

  async function fixtureDirectory() {
    const directory = await mkdtemp(join(tmpdir(), "moshi-notification-prefs-"));
    directories.push(directory);
    return directory;
  }

  afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  });

  it("exposes get and save, persists normalized preferences, and returns detached snapshots", async () => {
    const directory = join(await fixtureDirectory(), "mobile");
    const file = join(directory, filename);
    const handlers = createMobileNotificationPrefsHandlers(new MobileNotificationPrefsStore(directory));
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(handlers.get()).toEqual({ ...defaults, timeZone });
    const expected = { ...defaults, notifyApproval: false, quietHoursEnabled: true, quietEndMinutes: 420 };
    await expect(handlers.save({ notifyApproval: false })).rejects.toThrow("Invalid notification preferences.");
    const saved = await handlers.save(expected);
    expect(saved).toEqual({ ...expected, timeZone });
    saved.notifyApproval = true;
    handlers.get().quietEndMinutes = 0;
    expect(handlers.get()).toEqual({ ...expected, timeZone });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(expected);
    expect(new MobileNotificationPrefsStore(directory).get()).toEqual(expected);
    expect(await readdir(directory)).toEqual([filename]);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("loads partial legacy preferences and recovers from malformed JSON", async () => {
    const directory = await fixtureDirectory();
    const file = join(directory, filename);
    await writeFile(file, '{"notifyBell":true,"quietEndMinutes":1500}');
    expect(new MobileNotificationPrefsStore(directory).get()).toEqual({ ...defaults, notifyBell: true });
    await writeFile(file, "{");
    const store = new MobileNotificationPrefsStore(directory);
    expect(store.get()).toEqual(defaults);
    const saved = await store.save({ notifyCompleted: false });
    expect(new MobileNotificationPrefsStore(directory).get()).toEqual(saved);
  });

  it("uses the existing desktop rule until a shared rule has been saved", async () => {
    const directory = await fixtureDirectory();
    const store = new MobileNotificationPrefsStore(directory);
    expect(store.allowsDesktopNotification("bell", false)).toBe(false);
    expect(store.allowsDesktopNotification("bell", true)).toBe(true);
    await store.save({ ...defaults, notifyBell: true, notifyLongCommand: false });
    expect(store.allowsDesktopNotification("bell", false)).toBe(true);
    expect(store.allowsDesktopNotification("long-command", true)).toBe(false);
  });

  it("serializes concurrent saves and synchronizes the desktop after each commit", async () => {
    const directory = await fixtureDirectory();
    let release!: () => void;
    let started!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const syncing = new Promise<void>((resolve) => { started = resolve; });
    const setLongCommandEnabled = vi.fn<(enabled: boolean) => void | Promise<void>>()
      .mockImplementationOnce(() => { started(); return pending; });
    const setBellEnabled = vi.fn();
    const store = new MobileNotificationPrefsStore(directory, { setLongCommandEnabled, setBellEnabled });
    const first = store.save({ notifyLongCommand: false, notifyBell: true });
    const second = store.save({ notifyLongCommand: true, notifyBell: false });
    await syncing;
    try {
      expect(store.get()).toMatchObject({ notifyLongCommand: false, notifyBell: true });
      expect(new MobileNotificationPrefsStore(directory).get()).toEqual(store.get());
      expect(setLongCommandEnabled.mock.calls).toEqual([[false]]);
      expect(setBellEnabled).not.toHaveBeenCalled();
    } finally {
      release();
      await Promise.all([first, second]);
    }
    expect(setLongCommandEnabled.mock.calls).toEqual([[false], [true]]);
    expect(setBellEnabled.mock.calls).toEqual([[true], [false]]);
    expect(new MobileNotificationPrefsStore(directory).get()).toEqual(defaults);
  });

  it("keeps the previous preferences and retries after an atomic replacement fails", async () => {
    const directory = await fixtureDirectory();
    const file = join(directory, filename);
    const setBellEnabled = vi.fn();
    const store = new MobileNotificationPrefsStore(directory, { setBellEnabled });
    await mkdir(file);
    await expect(store.save({ notifyBell: true })).rejects.toThrow();
    expect(store.get()).toEqual(defaults);
    expect(setBellEnabled).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([filename]);
    await rm(file, { recursive: true });
    await expect(store.save({ notifyBell: true })).resolves.toEqual({ ...defaults, notifyBell: true });
    expect(setBellEnabled).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("retains a successful commit and retries a failed desktop sync on save", async () => {
    const directory = await fixtureDirectory();
    const setLongCommandEnabled = vi.fn().mockRejectedValueOnce(new Error("desktop sync failed"));
    const store = new MobileNotificationPrefsStore(directory, { setLongCommandEnabled });
    await expect(store.save({ notifyLongCommand: false })).rejects.toThrow("desktop sync failed");
    expect(new MobileNotificationPrefsStore(directory).get()).toEqual({ ...defaults, notifyLongCommand: false });
    await expect(store.save({ notifyLongCommand: false })).resolves.toEqual(store.get());
    expect(setLongCommandEnabled.mock.calls).toEqual([[false], [false]]);
  });
});
