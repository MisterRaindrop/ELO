/** Desktop-only: none of these handlers enter the phone's command registry. */
export const floatingWorkspaceChannels = {
  get: "moshi-floating:get",
  settings: "moshi-floating:settings",
  pickDirectory: "moshi-floating:pick-directory",
  save: "moshi-floating:save",
  create: "moshi-floating:create",
  close: "moshi-floating:close",
  notes: "moshi-floating:notes",
  openNote: "moshi-floating:open-note",
  openDocument: "moshi-floating:open-document",
  readNote: "moshi-floating:read-note",
  writeNote: "moshi-floating:write-note",
  readAsset: "moshi-floating:read-asset",
  terminalOpen: "moshi-floating:terminal-open",
  terminalReady: "moshi-floating:terminal-ready",
  terminalWrite: "moshi-floating:terminal-write",
  terminalResize: "moshi-floating:terminal-resize",
  terminalDetach: "moshi-floating:terminal-detach",
  browserSync: "moshi-floating:browser-sync",
  browserAction: "moshi-floating:browser-action",
} as const;
export const floatingWorkspaceInvokeChannels: readonly string[] = Object.values(floatingWorkspaceChannels);
export const floatingWorkspaceEventChannel = "moshi-floating:event";
