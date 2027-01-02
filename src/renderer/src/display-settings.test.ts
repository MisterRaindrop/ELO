import { describe, expect, it } from "vitest";
import { CHAT_SETTINGS_STORAGE_KEY, loadChatSettings, saveChatSettings } from "./chat/chat-settings";
import {
  DISPLAY_SETTINGS_STORAGE_KEY,
  defaultDisplaySettings,
  fontPresets,
  loadDisplaySettings,
  resolveColorScheme,
  saveDisplaySettings,
} from "./display-settings";

function memoryStorage(initial?: string): Storage {
  const values = new Map<string, string>();
  if (initial !== undefined) values.set(DISPLAY_SETTINGS_STORAGE_KEY, initial);
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, value); },
  };
}

describe("display settings", () => {
  it("only enables legacy surface docking on explicit opt-in and persists both states", () => {
    expect(defaultDisplaySettings.surfaceDockingEnabled).toBe(false);
    for (const surfaceDockingEnabled of [undefined, false, "true", 1, null]) {
      expect(loadDisplaySettings(memoryStorage(JSON.stringify({ surfaceDockingEnabled }))).surfaceDockingEnabled).toBe(false);
    }
    const storage = memoryStorage();
    for (const surfaceDockingEnabled of [true, false]) {
      saveDisplaySettings({ ...defaultDisplaySettings, surfaceDockingEnabled }, storage);
      expect(loadDisplaySettings(storage).surfaceDockingEnabled).toBe(surfaceDockingEnabled);
    }
  });

  it("defaults UI and chat to Google Sans Flex and preserves the CJK line height across saves", () => {
    const stack = '"ELO Sans", "ELO CJK", "PingFang SC", -apple-system, BlinkMacSystemFont, sans-serif';
    for (const initial of [undefined, {}, { appFontFamily: "", fontFamily: "" }, { appFontFamily: null, fontFamily: 42 }]) {
      const storage = memoryStorage(JSON.stringify(initial));
      if (initial) storage.setItem(CHAT_SETTINGS_STORAGE_KEY, JSON.stringify(initial));
      const display = loadDisplaySettings(storage);
      const chat = loadChatSettings(storage);
      expect(display.appFontFamily).toBe(stack);
      expect(chat.fontFamily).toBe(stack);
      saveDisplaySettings(display, storage);
      saveChatSettings(chat, storage);
      expect(loadDisplaySettings(storage)).toMatchObject({ appFontFamily: stack, messageLineHeight: 1.58 });
      expect(loadChatSettings(storage).fontFamily).toBe(stack);
    }
  });

  it("switches both font fields between Inter, macOS and Google Sans Flex", () => {
    const storage = memoryStorage();
    expect(fontPresets.inter).toMatch(/^"Inter Variable", "Inter",/u);
    expect(fontPresets.system).toMatch(/^-apple-system,/u);
    for (const preset of ["inter", "system", "google-sans"] as const) {
      saveDisplaySettings({ ...loadDisplaySettings(storage), appFontFamily: preset }, storage);
      saveChatSettings({ ...loadChatSettings(storage), fontFamily: preset }, storage);
      expect(loadDisplaySettings(storage).appFontFamily).toBe(fontPresets[preset]);
      expect(loadChatSettings(storage).fontFamily).toBe(fontPresets[preset]);
    }
  });

  it("retains independent legacy families and terminal preferences", () => {
    const display = { appFontFamily: "Inter", terminalFontFamily: "Menlo", messageLineHeight: 1.7 };
    const chat = { fontFamily: '"My Font", serif', matchTerminal: true };
    const storage = memoryStorage(JSON.stringify(display));
    storage.setItem(CHAT_SETTINGS_STORAGE_KEY, JSON.stringify(chat));
    expect(loadDisplaySettings(storage)).toMatchObject(display);
    expect(loadChatSettings(storage)).toMatchObject(chat);
  });

  it("migrates terminal preferences without changing existing behaviour", () => {
    const settings = loadDisplaySettings(memoryStorage('{"terminalTheme":"tokyo-night","terminalFontSize":17}'));
    expect(settings).toMatchObject({
      terminalTheme: "tokyo-night", terminalFontSize: 17,
      terminalFontWeight: 400, terminalFontWeightBold: 700, terminalLineHeight: 1,
      terminalCursorStyle: "block", terminalCursorBlink: true, terminalCursorOpacity: 1,
      terminalPadding: 12, terminalInactivePaneDim: 0.1, terminalDividerThickness: 3,
      terminalScrollSensitivity: 1, terminalFastScrollSensitivity: 5, terminalTuiScrollSensitivity: 1,
      terminalScrollOnInput: true, terminalCopyOnSelect: false, terminalRightClickPaste: false,
      terminalTrimGutter: false, terminalScrollback: 2_000, terminalMacOptionAsAlt: "off",
    });
  });

  it("round trips the first terminal batch and rejects malformed values", () => {
    const storage = memoryStorage();
    const changes = {
      terminalGpu: "on" as const, terminalFontWeight: 500, terminalFontWeightBold: 800,
      terminalLineHeight: 1.5, terminalCursorStyle: "bar" as const, terminalCursorBlink: false,
      terminalCursorOpacity: 0.5, terminalPadding: 12, terminalInactivePaneDim: 0.3,
      terminalDividerThickness: 6, terminalScrollSensitivity: 2, terminalFastScrollSensitivity: 8,
      terminalTuiScrollSensitivity: 3, terminalScrollOnInput: false, terminalCopyOnSelect: true,
      terminalRightClickPaste: true, terminalTrimGutter: true, terminalScrollback: 25_000,
      terminalMacOptionAsAlt: "left" as const,
    };
    saveDisplaySettings({ ...loadDisplaySettings(storage), ...changes }, storage);
    expect(loadDisplaySettings(storage)).toMatchObject(changes);
    expect(loadDisplaySettings(memoryStorage(JSON.stringify({
      terminalFontWeight: 999, terminalLineHeight: 0, terminalCursorOpacity: 2,
      terminalScrollback: 50_001, terminalScrollSensitivity: "2", terminalCursorBlink: "false",
      terminalMacOptionAsAlt: "invalid", terminalCopyOnSelect: "true",
    })))).toMatchObject({
      terminalFontWeight: 400, terminalLineHeight: 1, terminalCursorOpacity: 1,
      terminalScrollback: 2_000, terminalScrollSensitivity: 1, terminalCursorBlink: true,
      terminalMacOptionAsAlt: "off", terminalCopyOnSelect: false,
    });
  });

  it("keeps the Dock badge off by default and for stored settings without an explicit true", () => {
    expect(loadDisplaySettings(memoryStorage()).dockBadge).toBe(false);
    for (const dockBadge of [undefined, false, "true", 1, null]) {
      expect(loadDisplaySettings(memoryStorage(JSON.stringify({ appearance: "dark", dockBadge }))).dockBadge).toBe(false);
    }
    expect(loadDisplaySettings(memoryStorage(JSON.stringify({ dockBadge: true }))).dockBadge).toBe(true);
  });

  it("enables Agent notifications by default, restores legacy settings and persists opting out", () => {
    const storage = memoryStorage("{}");
    expect(loadDisplaySettings(storage)).toMatchObject({ agentSessionNotify: true });
    saveDisplaySettings({ ...loadDisplaySettings(storage), agentSessionNotify: false }, storage);
    expect(loadDisplaySettings(storage)).toMatchObject({ agentSessionNotify: false });
  });

  it("uses safe defaults for an empty or invalid store", () => {
    expect(loadDisplaySettings(memoryStorage())).toEqual({
      ...defaultDisplaySettings,
      appearance: "system",
      terminalTheme: "follow-window",
      terminalFont: "system-mono",
      terminalFontSize: 13,
      terminalFollowSkin: false,
      terminalGpu: "auto",
      terminalLigatures: "auto",
      terminalInlineImages: true,
      terminalCommandNotifySeconds: 10,
      terminalBellNotify: false,
      agentSessionNotify: true,
      sessionDoneNotify: true,
      dockBadge: false,
      revealSessions: true,
      revealBots: true,
      trackpadSwipeNavigation: true,
      messageFontSize: 14,
      messageLineHeight: 1.58,
      messageWidth: 640,
    });
    expect(loadDisplaySettings(memoryStorage("not-json"))).toEqual({
      ...defaultDisplaySettings,
      appearance: "system",
      terminalTheme: "follow-window",
      terminalFont: "system-mono",
      terminalFontSize: 13,
      terminalFollowSkin: false,
      terminalGpu: "auto",
      terminalLigatures: "auto",
      terminalInlineImages: true,
      terminalCommandNotifySeconds: 10,
      terminalBellNotify: false,
      agentSessionNotify: true,
      sessionDoneNotify: true,
      dockBadge: false,
      revealSessions: true,
      revealBots: true,
      trackpadSwipeNavigation: true,
      messageFontSize: 14,
      messageLineHeight: 1.58,
      messageWidth: 640,
    });
  });

  it("persists terminal-only appearance settings", () => {
    const storage = memoryStorage();
    saveDisplaySettings({
      ...defaultDisplaySettings,
      appearance: "light",
      terminalTheme: "tokyo-night",
      terminalFont: "jetbrains-mono",
      terminalFontSize: 16,
      terminalFollowSkin: true,
      terminalGpu: "off",
      terminalLigatures: "on",
      terminalInlineImages: false,
      terminalCommandNotifySeconds: 30,
      terminalBellNotify: true,
      agentSessionNotify: false,
      sessionDoneNotify: false,
      dockBadge: false,
      revealSessions: false,
      revealBots: true,
      trackpadSwipeNavigation: true,
      messageFontSize: 15,
      messageLineHeight: 1.85,
      messageWidth: 720,
    }, storage);
    expect(loadDisplaySettings(storage)).toEqual({
      ...defaultDisplaySettings,
      appearance: "light",
      terminalTheme: "tokyo-night",
      terminalFont: "jetbrains-mono",
      terminalFontSize: 16,
      terminalFollowSkin: true,
      terminalGpu: "off",
      terminalLigatures: "on",
      terminalInlineImages: false,
      terminalCommandNotifySeconds: 30,
      terminalBellNotify: true,
      agentSessionNotify: false,
      sessionDoneNotify: false,
      dockBadge: false,
      revealSessions: false,
      revealBots: true,
      trackpadSwipeNavigation: true,
      messageFontSize: 15,
      messageLineHeight: 1.85,
      messageWidth: 720,
    });
  });

  it("falls back safely for unsupported terminal settings", () => {
    expect(loadDisplaySettings(memoryStorage(JSON.stringify({
      ...defaultDisplaySettings,
      appearance: "dark",
      terminalTheme: "unknown",
      terminalFont: "Comic Sans",
      terminalFontSize: 72,
      terminalGpu: "webgpu",
      terminalLigatures: "always",
      terminalInlineImages: "yes",
      terminalCommandNotifySeconds: 7,
      terminalBellNotify: "yes",
    })))).toEqual({
      ...defaultDisplaySettings,
      appearance: "dark",
      terminalTheme: "follow-window",
      terminalFont: "system-mono",
      terminalFontSize: 13,
      terminalFollowSkin: false,
      terminalGpu: "auto",
      terminalLigatures: "auto",
      terminalInlineImages: true,
      terminalCommandNotifySeconds: 10,
      terminalBellNotify: false,
      agentSessionNotify: true,
      sessionDoneNotify: true,
      dockBadge: false,
      revealSessions: true,
      revealBots: true,
      trackpadSwipeNavigation: true,
      messageFontSize: 14,
      messageLineHeight: 1.58,
      messageWidth: 640,
    });
  });

  it.each(["sf-mono", "menlo"])(
    "falls back to system monospace for removed font %s",
    (terminalFont) => {
      expect(loadDisplaySettings(memoryStorage(JSON.stringify({
        terminalFont,
      })))).toEqual(expect.objectContaining({
        terminalFont: "system-mono",
      }));
    },
  );

  it("keeps conversation text within its ranges, snapped to the step", () => {
    expect(loadDisplaySettings(memoryStorage(JSON.stringify({ messageFontSize: 40, messageLineHeight: 1.7000000001, messageWidth: "wide" }))))
      .toEqual(expect.objectContaining({ messageFontSize: 14, messageLineHeight: 1.7, messageWidth: 640 }));
    expect(loadDisplaySettings(memoryStorage(JSON.stringify({ messageFontSize: 12, messageLineHeight: 2, messageWidth: 1200 }))))
      .toEqual(expect.objectContaining({ messageFontSize: 12, messageLineHeight: 2, messageWidth: 1200 }));
  });

  it("resolves the system appearance dynamically", () => {
    expect(resolveColorScheme("system", true)).toBe("dark");
    expect(resolveColorScheme("system", false)).toBe("light");
    expect(resolveColorScheme("dark", false)).toBe("dark");
  });

  it.each([undefined, "true", 1, null, false])("keeps terminal skin opt-in for legacy or invalid value %s", (terminalFollowSkin) => {
    const storage = memoryStorage(JSON.stringify({ terminalTheme: "tokyo-night", terminalFollowSkin }));
    const settings = loadDisplaySettings(storage);
    expect(settings.terminalFollowSkin).toBe(false);
    expect(settings.terminalTheme).toBe("tokyo-night");
    saveDisplaySettings({ ...settings, terminalFollowSkin: true }, storage);
    expect(loadDisplaySettings(storage).terminalFollowSkin).toBe(true);
    saveDisplaySettings({ ...settings, terminalFollowSkin: false }, storage);
    expect(loadDisplaySettings(storage)).toEqual(settings);
  });

  it("defaults worktreeDrivenMode to false and persists opting in and back out", () => {
    expect(defaultDisplaySettings.worktreeDrivenMode).toBe(false);
    expect(loadDisplaySettings(memoryStorage()).worktreeDrivenMode).toBe(false);
    for (const invalid of [undefined, false, "true", 1, null]) {
      expect(loadDisplaySettings(memoryStorage(JSON.stringify({ worktreeDrivenMode: invalid }))).worktreeDrivenMode).toBe(false);
    }
    const storage = memoryStorage();
    saveDisplaySettings({ ...defaultDisplaySettings, worktreeDrivenMode: true }, storage);
    expect(loadDisplaySettings(storage).worktreeDrivenMode).toBe(true);
    saveDisplaySettings({ ...defaultDisplaySettings, worktreeDrivenMode: false }, storage);
    expect(loadDisplaySettings(storage).worktreeDrivenMode).toBe(false);
  });

  it("defaults botsEnabled to true and persists opting out and back in", () => {
    expect(defaultDisplaySettings.botsEnabled).toBe(true);
    expect(loadDisplaySettings(memoryStorage()).botsEnabled).toBe(true);
    for (const value of [undefined, true, "false", 0, null]) {
      expect(loadDisplaySettings(memoryStorage(JSON.stringify({ botsEnabled: value }))).botsEnabled).toBe(true);
    }
    const storage = memoryStorage();
    saveDisplaySettings({ ...defaultDisplaySettings, botsEnabled: false }, storage);
    expect(loadDisplaySettings(storage).botsEnabled).toBe(false);
    saveDisplaySettings({ ...defaultDisplaySettings, botsEnabled: true }, storage);
    expect(loadDisplaySettings(storage).botsEnabled).toBe(true);
  });
});


it("defaults delete confirmations to true and round trips explicit opt-outs", () => {
  expect(defaultDisplaySettings).toMatchObject({ confirmDeleteSession: true, confirmDeleteWorktree: true });
  for (const input of [{}, { confirmDeleteSession: "false", confirmDeleteWorktree: null }]) {
    expect(loadDisplaySettings(memoryStorage(JSON.stringify(input)))).toMatchObject({ confirmDeleteSession: true, confirmDeleteWorktree: true });
  }
  const storage = memoryStorage();
  saveDisplaySettings({ ...defaultDisplaySettings, confirmDeleteSession: false, confirmDeleteWorktree: false }, storage);
  expect(loadDisplaySettings(storage)).toMatchObject({ confirmDeleteSession: false, confirmDeleteWorktree: false });
});

it("defaults performanceMode to false and persists opting in and back out", () => {
  expect(defaultDisplaySettings.performanceMode).toBe(false);
  expect(loadDisplaySettings(memoryStorage()).performanceMode).toBe(false);
  for (const invalid of [undefined, false, "true", 1, null]) {
    expect(loadDisplaySettings(memoryStorage(JSON.stringify({ performanceMode: invalid }))).performanceMode).toBe(false);
  }
  const storage = memoryStorage();
  saveDisplaySettings({ ...defaultDisplaySettings, performanceMode: true }, storage);
  expect(loadDisplaySettings(storage).performanceMode).toBe(true);
  saveDisplaySettings({ ...defaultDisplaySettings, performanceMode: false }, storage);
  expect(loadDisplaySettings(storage).performanceMode).toBe(false);
});
