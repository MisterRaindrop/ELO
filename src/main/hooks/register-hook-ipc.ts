import { ipcMain } from "electron";
import type { HostRecord } from "../../shared/contracts";
import { hookChannels } from "../../shared/hook-contracts";
import type { HookInstaller } from "./HookInstaller";

export function registerHookIpc(
  installer: HookInstaller,
  findHost: (hostId: string) => Promise<HostRecord | undefined>,
  onChanged: (host: HostRecord) => void,
  trustedSender?: (event: Electron.IpcMainInvokeEvent) => boolean,
): () => void {
  const withHost = async (input: unknown): Promise<HostRecord> => {
    const hostId = typeof input === "string" ? input : undefined;
    if (!hostId || hostId.length > 200) throw new Error("无效的主机");
    const host = await findHost(hostId);
    if (!host) throw new Error("主机不存在");
    return host;
  };
  const handlers: Record<string, (input: unknown) => Promise<unknown>> = {
    [hookChannels.status]: async (input) => installer.status(await withHost(input)),
    [hookChannels.install]: async (input) => {
      const host = await withHost(input);
      const status = await installer.install(host);
      onChanged(host);
      return status;
    },
    [hookChannels.update]: async (input) => {
      const host = await withHost(input);
      const { updated, ...status } = await installer.update(host);
      if (updated) onChanged(host);
      return status;
    },
    [hookChannels.uninstall]: async (input) => {
      const host = await withHost(input);
      const status = await installer.uninstall(host);
      onChanged(host);
      return status;
    },
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, input) => {
      if (event.senderFrame !== event.sender.mainFrame || (trustedSender && !trustedSender(event))) throw new Error("Untrusted hook request");
      return handler(input);
    });
  }
  return () => Object.keys(handlers).forEach((channel) => ipcMain.removeHandler(channel));
}
