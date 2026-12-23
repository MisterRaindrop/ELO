export const botGlobalChannels = {
  settingsGet: "core-settings:get",
  settingsSave: "core-settings:save",
} as const;

export const botGlobalInvokeChannels: readonly string[] = Object.values(botGlobalChannels);
