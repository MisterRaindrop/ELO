import { BrowserWindow, ipcMain } from "electron";
import {
  isUpdateDelayDays,
  updaterChangedChannel,
  updaterChannels,
  type InstallUpdateInput,
  type UpdateState,
} from "../../shared/updater-contracts";
import type { UpdateService } from "./UpdateService";

export function registerUpdaterIpc(
  service: UpdateService,
  isTrustedSender?: (event: Electron.IpcMainInvokeEvent) => boolean,
): () => void {
  const broadcast = (state: UpdateState): void => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send(updaterChangedChannel, state);
      }
    }
  };

  const guard = <T>(handler: (event: Electron.IpcMainInvokeEvent, input?: never) => T) =>
    (event: Electron.IpcMainInvokeEvent, input?: unknown): T => {
      if (isTrustedSender && !isTrustedSender(event)) {
        throw new Error("Untrusted IPC sender");
      }
      return handler(event, input as never);
    };

  const offChange = service.onChange(broadcast);

  ipcMain.handle(updaterChannels.getState, guard(() => service.getState()));
  ipcMain.handle(updaterChannels.check, guard((_event, input?: { manual?: unknown }) => {
    const manual = typeof input?.manual === "boolean" ? input.manual : true;
    return service.checkForUpdates({ manual });
  }));
  ipcMain.handle(updaterChannels.download, guard(() => service.downloadUpdate()));
  ipcMain.handle(updaterChannels.pause, guard(() => service.pauseDownload()));
  ipcMain.handle(updaterChannels.resume, guard(() => service.resumeDownload()));
  ipcMain.handle(updaterChannels.cancel, guard(() => service.cancelDownload()));
  ipcMain.handle(updaterChannels.installAndRestart, guard((_event, input?: InstallUpdateInput) => {
    const force = input?.force === true;
    return service.installAndRestart({ force });
  }));
  ipcMain.handle(updaterChannels.scheduleInstallOnQuit, guard(() => service.scheduleInstallOnQuit()));
  ipcMain.handle(updaterChannels.cancelInstallOnQuit, guard(() => service.cancelInstallOnQuit()));
  ipcMain.handle(updaterChannels.dismiss, guard((_event, input?: { version?: unknown }) => {
    const version = typeof input?.version === "string" ? input.version : undefined;
    return service.dismiss(version);
  }));
  ipcMain.handle(updaterChannels.setPreferences, guard((_event, input?: { autoDownload?: unknown; updateDelayDays?: unknown }) => {
    return service.setPreferences({
      ...(typeof input?.autoDownload === "boolean" ? { autoDownload: input.autoDownload } : {}),
      ...(isUpdateDelayDays(input?.updateDelayDays) ? { updateDelayDays: input.updateDelayDays } : {}),
    });
  }));
  ipcMain.handle(updaterChannels.setPrivateToken, guard((_event, input?: { token?: unknown }) => {
    if (typeof input?.token !== "string") throw new Error("GitHub Token 格式不正确");
    return service.setPrivateToken(input.token);
  }));
  ipcMain.handle(updaterChannels.clearPrivateToken, guard(() => service.clearPrivateToken()));

  return () => {
    offChange();
    for (const channel of Object.values(updaterChannels)) {
      ipcMain.removeHandler(channel);
    }
  };
}
