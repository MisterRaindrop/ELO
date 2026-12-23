import { ipcMain } from "electron";
import { mobileSettingsChannels, type MobileSettingsStatus, type RelayConnectionTest } from "../../shared/mobile-settings";
import { pairingPermissions, type MobilePermissions } from "./mobile-persistence";

export interface MobileSettingsControl {
  status(): Promise<MobileSettingsStatus>;
  pair(permissions?: MobilePermissions): Promise<void>;
  revokeAll(): Promise<void>;
  revokeDevice(deviceId: string): Promise<void>;
  disable(): Promise<void>;
  saveRelayConfig(input: unknown): Promise<void>;
  testRelayConfig(input: unknown): Promise<RelayConnectionTest>;
}

const unavailable: MobileSettingsStatus = {
  available: false, enabled: false, running: false, tailscale: false, authorizationBlocked: false, devices: [],
  relay: { enabled: false, url: "", serverId: "", hasSecret: false, state: "off" },
};

export function registerMobileSettingsIpc(
  runtime: () => MobileSettingsControl | undefined,
  trustedSender: (event: Electron.IpcMainInvokeEvent) => boolean,
): () => void {
  const status = async () => (await runtime()?.status()) ?? unavailable;
  const control = () => {
    const value = runtime();
    if (!value) throw new Error("手机连接服务还没有启动");
    return value;
  };
  const act = (action: (runtime: MobileSettingsControl, input: unknown) => Promise<void>) => async (input: unknown) => {
    await action(control(), input);
    return status();
  };
  const handlers: Record<string, (input: unknown) => Promise<MobileSettingsStatus | RelayConnectionTest>> = {
    [mobileSettingsChannels.status]: status,
    [mobileSettingsChannels.pair]: act((value, input) => {
      if (input === undefined || input === null) return value.pair();
      return value.pair(pairingPermissions(input));
    }),
    [mobileSettingsChannels.revoke]: act((value) => value.revokeAll()),
    [mobileSettingsChannels.revokeDevice]: act((value, input) => {
      if (typeof input !== "string") throw new Error("设备 ID 无效");
      return value.revokeDevice(input);
    }),
    [mobileSettingsChannels.disable]: act((value) => value.disable()),
    [mobileSettingsChannels.saveRelay]: act((value, input) => value.saveRelayConfig(input)),
    [mobileSettingsChannels.testRelay]: (input) => control().testRelayConfig(input),
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (event, input: unknown) => {
      if (!trustedSender(event)) throw new Error("Untrusted IPC request");
      return handler(input);
    });
  }
  return () => {
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
  };
}
