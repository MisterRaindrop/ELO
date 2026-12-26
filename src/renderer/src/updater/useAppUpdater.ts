import { useCallback, useEffect, useRef, useState } from "react";
import { ipcChannels } from "../../../shared/contracts";
import { activeLanguage } from "../locale";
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
  const checkSequence = useRef(0);
  const checkFailed = useRef(false);
  const pendingCheck = useRef<{ timer: number; finish: () => void } | null>(null);
  const endCheck = useCallback(() => {
    const pending = pendingCheck.current;
    if (!pending) return;
    pendingCheck.current = null;
    window.clearTimeout(pending.timer);
    pending.finish();
    checkSequence.current += 1;
  }, []);

  const failCheck = useCallback((timeout: boolean) => {
    const current = previousStateRef.current;
    endCheck();
    if (!current || current.phase !== "checking") return;
    checkFailed.current = true;
    const en = activeLanguage() === "en";
    const error = timeout
      ? (en ? "Update check timed out. Check your connection and retry." : "检查更新超时。请检查网络连接后重试。")
      : (en ? "Could not check for updates. Please retry." : "无法检查更新，请重试。");
    const failed: UpdateState = { ...current, phase: "error", errorStage: "check", error };
    previousStateRef.current = failed;
    setState(failed);
  }, [endCheck]);

  // A successful invoke may still return "checking". Keep one deadline until
  // the driver reports a result, including checks initiated from the app menu.
  const watchCheck = useCallback((finish: () => void = () => undefined) => {
    pendingCheck.current = { timer: window.setTimeout(() => failCheck(true), 15_000), finish };
  }, [failCheck]);

  const handleStateUpdate = useCallback((next: UpdateState, promptOnManual = true): void => {
    const previous = previousStateRef.current;
    // A preference change can rebroadcast a stuck driver's "checking" snapshot.
    // Keep the new preferences, but don't hide Retry until a new check or result.
    if (checkFailed.current && !pendingCheck.current && next.phase === "checking" && previous?.phase === "error") {
      const failed = { ...next, phase: previous.phase, errorStage: previous.errorStage, error: previous.error };
      previousStateRef.current = failed;
      setState(failed);
      return;
    }
    checkFailed.current = false;
    if (next.phase !== "checking") endCheck();
    else if (next.manualCheck && !pendingCheck.current) watchCheck();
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
  }, [endCheck, watchCheck]);

  useEffect(() => {
    const bridge = window.moshi;
    if (!bridge?.invoke) return;
    let cancelled = false;
    let receivedBroadcast = false;
    void bridge
      .invoke<UpdateState>(updaterChannels.getState)
      .then((initial) => {
        if (!cancelled && !receivedBroadcast && !previousStateRef.current && initial) handleStateUpdate(initial, false);
      })
      .catch(() => undefined);

    const unsubscribe = bridge.onUpdaterChanged?.((next) => {
      receivedBroadcast = true;
      if (!cancelled) handleStateUpdate(next);
    });

    return () => {
      cancelled = true;
      endCheck();
      unsubscribe?.();
    };
  }, [handleStateUpdate, endCheck]);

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
    if (pendingCheck.current) return;
    const generation = ++checkSequence.current;
    const finished = new Promise<void>((resolve) => watchCheck(resolve));
    const current = previousStateRef.current;
    if (current) handleStateUpdate({ ...current, phase: "checking", manualCheck: true, error: undefined, errorStage: undefined });
    const response = window.moshi.invoke<UpdateState>(updaterChannels.check, { manual: true })
      .then((next) => {
        if (generation !== checkSequence.current) return;
        if (next) handleStateUpdate(next);
        else failCheck(false);
      }, () => { if (generation === checkSequence.current) failCheck(false); });
    await Promise.race([response, finished]);
  }, [handleStateUpdate, watchCheck, failCheck]);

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
