import { useCallback, useEffect, useRef, useState } from "react";
import { ipcChannels } from "../../../shared/contracts";
import {
  updaterChannels,
  type InstallUpdateResult,
  type SetUpdatePreferencesInput,
  type UpdateState,
} from "../../../shared/updater-contracts";

export interface UpdateConfirmationState {
  activeExecutions: number;
  activeReasons: string[];
}

export interface AppUpdaterController {
  state: UpdateState | null;
  dialogOpen: boolean;
  confirmInfo: UpdateConfirmationState | null;
  installError: string | null;
  openDialog(): void;
  closeDialog(): void;
  dismissDialog(): Promise<void>;
  checkForUpdates(options?: { openDialog?: boolean }): Promise<void>;
  downloadUpdate(): Promise<void>;
  pauseDownload(): Promise<void>;
  resumeDownload(): Promise<void>;
  cancelDownload(): Promise<void>;
  installAndRestart(force?: boolean): Promise<void>;
  scheduleInstallOnQuit(): Promise<void>;
  cancelInstallOnQuit(): Promise<void>;
  setPreferences(input: SetUpdatePreferencesInput): Promise<void>;
  setPrivateToken(token: string): Promise<void>;
  clearPrivateToken(): Promise<void>;
  openReleases(): void;
}

export function useAppUpdater(options: { settingsOpen?: boolean } = {}): AppUpdaterController {
  const [state, setState] = useState<UpdateState | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [confirmInfo, setConfirmInfo] = useState<UpdateConfirmationState | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);

  const settingsOpenRef = useRef(Boolean(options.settingsOpen));
  settingsOpenRef.current = Boolean(options.settingsOpen);
  const previousStateRef = useRef<UpdateState | null>(null);

  const handleStateUpdate = useCallback((next: UpdateState, promptOnManual = true): void => {
    const previous = previousStateRef.current;
    previousStateRef.current = next;
    setState(next);

    if (next.phase !== "downloaded") {
      setConfirmInfo(null);
    }

    // Surface a new manual request once, including a menu check that takes over a background check.
    if (
      promptOnManual && next.manualCheck && next.phase !== "installing" &&
      !settingsOpenRef.current &&
      (!previous?.manualCheck || (next.phase === "checking" && previous.phase !== "checking"))
    ) {
      setInstallError(null);
      setDialogOpen(true);
    }
  }, []);

  useEffect(() => {
    const bridge = window.moshi;
    if (!bridge?.invoke) return;
    let cancelled = false;
    let receivedBroadcast = false;
    void bridge
      .invoke<UpdateState>(updaterChannels.getState)
      .then((initial) => {
        if (!cancelled && !receivedBroadcast && initial) handleStateUpdate(initial, false);
      })
      .catch(() => undefined);

    const unsubscribe = bridge.onUpdaterChanged?.((next) => {
      receivedBroadcast = true;
      if (!cancelled) handleStateUpdate(next);
    });

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [handleStateUpdate]);

  const openDialog = useCallback((): void => {
    setInstallError(null);
    setConfirmInfo(null);
    setDialogOpen(true);
  }, []);

  const closeDialog = useCallback((): void => {
    if (state?.phase === "installing") return;
    setConfirmInfo(null);
    setInstallError(null);
    setDialogOpen(false);
  }, [state?.phase]);

  const dismissDialog = useCallback(async (): Promise<void> => {
    if (state?.phase === "installing") return;
    setConfirmInfo(null);
    setInstallError(null);
    setDialogOpen(false);
    if (state?.phase === "downloaded" && state.available?.version && window.moshi?.invoke) {
      const next = await window.moshi
        .invoke<UpdateState>(updaterChannels.dismiss, { version: state.available.version })
        .catch(() => null);
      if (next) handleStateUpdate(next, false);
    }
  }, [handleStateUpdate, state?.available?.version, state?.phase]);

  const checkForUpdates = useCallback(async ({ openDialog: shouldOpen = false } = {}): Promise<void> => {
    if (shouldOpen) {
      setInstallError(null);
      setConfirmInfo(null);
      setDialogOpen(true);
    }
    if (!window.moshi?.invoke) return;
    const next = await window.moshi
      .invoke<UpdateState>(updaterChannels.check, { manual: true })
      .catch(() => null);
    if (next) handleStateUpdate(next);
  }, [handleStateUpdate]);

  const downloadUpdate = useCallback(async (): Promise<void> => {
    if (!window.moshi?.invoke) return;
    setInstallError(null);
    const next = await window.moshi
      .invoke<UpdateState>(updaterChannels.download)
      .catch(() => null);
    if (next) handleStateUpdate(next);
  }, [handleStateUpdate]);

  const installAndRestart = useCallback(async (force = false): Promise<void> => {
    if (!window.moshi?.invoke) return;
    setInstallError(null);
    try {
      const result = await window.moshi.invoke<InstallUpdateResult>(updaterChannels.installAndRestart, { force });
      if (result.started) {
        setConfirmInfo(null);
        return;
      }
      if (result.needsConfirmation) {
        setConfirmInfo({
          activeExecutions: result.activeExecutions,
          activeReasons: result.activeReasons,
        });
        setDialogOpen(true);
        return;
      }
      setInstallError(result.error);
    } catch (error) {
      setInstallError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  const setInstallOnQuit = useCallback(async (pending: boolean): Promise<void> => {
    if (!window.moshi?.invoke) return;
    const channel = pending ? updaterChannels.scheduleInstallOnQuit : updaterChannels.cancelInstallOnQuit;
    const next = await window.moshi.invoke<UpdateState>(channel).catch(() => null);
    if (next) handleStateUpdate(next, false);
  }, [handleStateUpdate]);
  const scheduleInstallOnQuit = useCallback(() => setInstallOnQuit(true), [setInstallOnQuit]);
  const cancelInstallOnQuit = useCallback(() => setInstallOnQuit(false), [setInstallOnQuit]);

  const controlDownload = useCallback(async (channel: typeof updaterChannels.pause | typeof updaterChannels.resume | typeof updaterChannels.cancel): Promise<void> => {
    if (!window.moshi?.invoke) return;
    setInstallError(null);
    try {
      const next = await window.moshi.invoke<UpdateState>(channel);
      if (next) handleStateUpdate(next);
    } catch (error) {
      setInstallError(error instanceof Error ? error.message : String(error));
    }
  }, [handleStateUpdate]);
  const pauseDownload = useCallback(() => controlDownload(updaterChannels.pause), [controlDownload]);
  const resumeDownload = useCallback(() => controlDownload(updaterChannels.resume), [controlDownload]);
  const cancelDownload = useCallback(() => controlDownload(updaterChannels.cancel), [controlDownload]);

  const setPreferences = useCallback(async (input: SetUpdatePreferencesInput): Promise<void> => {
    if (!window.moshi?.invoke) return;
    const next = await window.moshi
      .invoke<UpdateState>(updaterChannels.setPreferences, input)
      .catch(() => null);
    if (next) handleStateUpdate(next);
  }, [handleStateUpdate]);

  const setPrivateToken = useCallback(async (token: string): Promise<void> => {
    if (!window.moshi?.invoke) return;
    const next = await window.moshi.invoke<UpdateState>(updaterChannels.setPrivateToken, { token });
    if (next) handleStateUpdate(next);
  }, [handleStateUpdate]);

  const clearPrivateToken = useCallback(async (): Promise<void> => {
    if (!window.moshi?.invoke) return;
    const next = await window.moshi.invoke<UpdateState>(updaterChannels.clearPrivateToken);
    if (next) handleStateUpdate(next);
  }, [handleStateUpdate]);

  const openReleases = useCallback((): void => {
    const url = state?.available?.releaseUrl ?? state?.releasesUrl;
    if (!url || !window.moshi?.invoke) return;
    void window.moshi.invoke(ipcChannels.externalOpen, { url }).catch(() => undefined);
  }, [state?.available?.releaseUrl, state?.releasesUrl]);

  return {
    state,
    dialogOpen,
    confirmInfo,
    installError,
    openDialog,
    closeDialog,
    dismissDialog,
    checkForUpdates,
    downloadUpdate,
    pauseDownload,
    resumeDownload,
    cancelDownload,
    installAndRestart,
    scheduleInstallOnQuit,
    cancelInstallOnQuit,
    setPreferences,
    setPrivateToken,
    clearPrivateToken,
    openReleases,
  };
}
