import { describe, expect, it, vi } from "vitest";
import { defaultCoreSettings, executionChannels } from "../../shared/execution-contracts";
import { botGlobalSettingsHandlers } from "./register-bot-global-settings-ipc";

describe("Bot global settings handlers", () => {
  it("returns stored settings and applies runtime effects only after a successful save", () => {
    const saved = { ...defaultCoreSettings, preventSleep: false };
    const store = { settings: vi.fn(() => defaultCoreSettings), saveSettings: vi.fn(() => saved) };
    const afterSave = vi.fn();
    const handlers = botGlobalSettingsHandlers(store, afterSave);
    expect(handlers[executionChannels.settingsGet]()).toBe(defaultCoreSettings);
    expect(handlers[executionChannels.settingsSave]({ preventSleep: false })).toBe(saved);
    expect(store.saveSettings).toHaveBeenCalledWith({ preventSleep: false });
    expect(afterSave).toHaveBeenCalledWith(saved);
    store.saveSettings.mockImplementationOnce(() => { throw new Error("invalid"); });
    expect(() => handlers[executionChannels.settingsSave]({})).toThrow("invalid");
    expect(afterSave).toHaveBeenCalledOnce();
  });
});
