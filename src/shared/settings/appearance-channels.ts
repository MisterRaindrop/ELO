export const appearanceChannels = {
  languageSet: "language:set",
  windowAppearanceSet: "window:set-appearance",
  uiZoomGet: "appearance:ui-zoom-get",
  uiZoomSet: "appearance:ui-zoom-set",
  fontsList: "appearance:fonts-list",
  terminalConfigImport: "appearance:terminal-config-import",
  terminalThemeImport: "appearance:terminal-theme-import",
  skinGet: "skin:get",
  skinApply: "skin:apply",
  skinImport: "skin:import",
  skinRemove: "skin:remove",
  skinExport: "skin:export",
} as const;

export const appearanceInvokeChannels: readonly string[] = Object.values(appearanceChannels);
