export {
  DEFAULT_RELEASES_URL,
  UpdateService,
  detectUnsupportedInstallReason,
  formatUpdaterError,
  normalizeReleaseNotes,
  type ActiveWorkSummary,
  type UpdateServiceOptions,
  type UpdaterCheckOptions,
  type UpdaterDriver,
  type UpdaterDriverEvents,
} from "./UpdateService";
export { createElectronUpdaterDriver, createSimulatedUpdaterDriver } from "./electron-driver";
export { registerUpdaterIpc } from "./register-updater-ipc";
