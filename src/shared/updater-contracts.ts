export type UpdateChannel = "latest";
export type UpdateDelayDays = 0 | 3 | 7 | "never";

export type UpdatePhase =
  | "disabled"
  | "unsupported"
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "paused"
  | "downloaded"
  | "installing"
  | "error";

export interface UpdateProgress {
  percent: number;
  bytesPerSecond: number;
  transferred: number;
  total: number;
}

export interface UpdateReleaseInfo {
  version: string;
  releaseName?: string;
  releaseDate?: string;
  releaseNotes?: string;
  releaseUrl?: string;
}

export interface UpdatePreferences {
  autoDownload: boolean;
  channel: UpdateChannel;
  updateDelayDays: UpdateDelayDays;
  dismissedVersion?: string;
  seenReleases?: Record<string, string>;
}

export interface UpdateState {
  phase: UpdatePhase;
  currentVersion: string;
  channel: UpdateChannel;
  autoDownload: boolean;
  updateDelayDays: UpdateDelayDays;
  delayedRelease?: { version: string; availableAt: string; releaseUrl?: string };
  installOnQuitPending: boolean;
  dismissedVersion?: string;
  lastCheckedAt?: string;
  available?: UpdateReleaseInfo;
  progress?: UpdateProgress;
  error?: string;
  errorStage?: "check" | "download" | "install";
  /** True when the latest check or action was explicitly triggered by the user. */
  manualCheck: boolean;
  /** Explanation shown when updates are disabled (dev) or unsupported (read-only mount). */
  reason?: string;
  /** Fallback GitHub Releases URL for manual download. */
  releasesUrl: string;
  /** True when a personal GitHub token for private-repo updates is saved in Keychain. */
  hasPrivateToken: boolean;
}

export interface InstallUpdateInput {
  force?: boolean;
}

export type InstallUpdateResult =
  | { started: true }
  | {
      started: false;
      needsConfirmation: true;
      activeExecutions: number;
      activeReasons: string[];
    }
  | {
      started: false;
      needsConfirmation?: false;
      error: string;
    };

export interface SetUpdatePreferencesInput {
  autoDownload?: boolean;
  updateDelayDays?: UpdateDelayDays;
}

export const updaterChannels = {
  getState: "updater:get-state",
  check: "updater:check",
  download: "updater:download",
  pause: "updater:pause",
  resume: "updater:resume",
  cancel: "updater:cancel",
  installAndRestart: "updater:install-and-restart",
  scheduleInstallOnQuit: "updater:schedule-install-on-quit",
  cancelInstallOnQuit: "updater:cancel-install-on-quit",
  dismiss: "updater:dismiss",
  setPreferences: "updater:set-preferences",
  setPrivateToken: "updater:set-private-token",
  clearPrivateToken: "updater:clear-private-token",
} as const;

export const updaterChangedChannel = "updater:changed";

export function isUpdateChannel(value: unknown): value is UpdateChannel {
  return value === "latest";
}

export function isUpdateDelayDays(value: unknown): value is UpdateDelayDays {
  return value === 0 || value === 3 || value === 7 || value === "never";
}

/**
 * Moshi Hub updates exclusively on the Stable (`latest`) release channel.
 */
export function defaultUpdateChannelForVersion(_version: string): UpdateChannel {
  return "latest";
}
