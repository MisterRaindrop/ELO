import { ipcMain } from "electron";
import {
  isAccountProviderId,
  isSafeAccountId,
  isTerminalSwitchBehavior,
  normalizeAccountLabel,
  providerAccountChannels,
  SYSTEM_ACCOUNT_ID,
  type AccountProviderId,
  type AddProviderAccountResult,
  type ProviderAccountsSnapshot,
} from "../../shared/provider-accounts";
import type { ProviderAccountService } from "./ProviderAccountService";
import { readUsagePollingPreferences, type ProviderAccountSettings } from "./ProviderAccountStore";

export type ProviderAccountsIpcService = Pick<
  ProviderAccountService,
  | "getSnapshot"
  | "addAccount"
  | "activateAccount"
  | "renameAccount"
  | "removeAccount"
  | "updatePreferences"
  | "loginCommand"
>;

function requireObject(value: unknown, errorMessage: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(errorMessage);
  }
  return value as Record<string, unknown>;
}

function requireProvider(value: unknown): AccountProviderId {
  if (!isAccountProviderId(value)) throw new Error("无效的 AI 提供商");
  return value;
}

function requireManagedAccountId(value: unknown): string {
  if (!isSafeAccountId(value)) throw new Error("无效的账户标识");
  return value;
}

function requireActivatableAccountId(value: unknown): string {
  if (value !== SYSTEM_ACCOUNT_ID && !isSafeAccountId(value)) {
    throw new Error("无效的账户标识");
  }
  return value;
}

/** The window's calls for 设置 › AI 提供商账户. */
export function providerAccountsHandlers(service: ProviderAccountsIpcService) {
  return {
    [providerAccountChannels.get]: async (): Promise<ProviderAccountsSnapshot> => {
      return service.getSnapshot();
    },
    [providerAccountChannels.refresh]: async (value: unknown): Promise<ProviderAccountsSnapshot> => {
      if (value === undefined || value === null) {
        return service.getSnapshot({ refresh: true, probeSystemCredentials: true });
      }
      const input = requireObject(value, "无效的账户刷新请求");
      if (input.provider === undefined) {
        return service.getSnapshot({ refresh: true, probeSystemCredentials: true });
      }
      const provider = requireProvider(input.provider);
      return service.getSnapshot({ refresh: true, provider, probeSystemCredentials: true });
    },
    [providerAccountChannels.add]: async (value: unknown): Promise<AddProviderAccountResult> => {
      const input = requireObject(value, "无效的新建账户请求");
      const provider = requireProvider(input.provider);
      const label = normalizeAccountLabel(input.label);
      return service.addAccount(provider, label);
    },
    [providerAccountChannels.activate]: async (value: unknown): Promise<ProviderAccountsSnapshot> => {
      const input = requireObject(value, "无效的切换账户请求");
      const provider = requireProvider(input.provider);
      const accountId = requireActivatableAccountId(input.accountId);
      return service.activateAccount(provider, accountId);
    },
    [providerAccountChannels.rename]: async (value: unknown): Promise<ProviderAccountsSnapshot> => {
      const input = requireObject(value, "无效的重命名账户请求");
      const provider = requireProvider(input.provider);
      const accountId = requireManagedAccountId(input.accountId);
      const label = normalizeAccountLabel(input.label);
      return service.renameAccount(provider, accountId, label);
    },
    [providerAccountChannels.remove]: async (value: unknown): Promise<ProviderAccountsSnapshot> => {
      const input = requireObject(value, "无效的删除账户请求");
      const provider = requireProvider(input.provider);
      const accountId = requireManagedAccountId(input.accountId);
      return service.removeAccount(provider, accountId);
    },
    [providerAccountChannels.updateSettings]: async (value: unknown): Promise<ProviderAccountsSnapshot> => {
      const input = requireObject(value, "无效的账户偏好设置");
      const patch: Partial<ProviderAccountSettings> = readUsagePollingPreferences(input, true);
      if (input.claudeUsagePolling !== undefined) {
        if (typeof input.claudeUsagePolling !== "boolean") {
          throw new Error("无效的 Claude 额度轮询设置");
        }
        patch.claudeUsagePolling = input.claudeUsagePolling;
      }
      if (input.claudeTerminalSwitchBehavior !== undefined) {
        if (!isTerminalSwitchBehavior(input.claudeTerminalSwitchBehavior)) {
          throw new Error("无效的终端切换策略");
        }
        patch.claudeTerminalSwitchBehavior = input.claudeTerminalSwitchBehavior;
      }
      if (input.autoFailoverOnUsageLimit !== undefined) {
        if (typeof input.autoFailoverOnUsageLimit !== "boolean") {
          throw new Error("无效的用量上限自动切换账户设置");
        }
        patch.autoFailoverOnUsageLimit = input.autoFailoverOnUsageLimit;
      }
      return service.updatePreferences(patch);
    },
    [providerAccountChannels.loginCommand]: async (value: unknown): Promise<{ command: string }> => {
      const input = requireObject(value, "无效的登录命令请求");
      const provider = requireProvider(input.provider);
      const accountId = requireManagedAccountId(input.accountId);
      return service.loginCommand(provider, accountId);
    },
  };
}

/** Desktop only: never in the phone's command registry (manages local AI provider profiles). */
export function registerProviderAccountsIpc(
  service: ProviderAccountsIpcService,
  trustedSender: (event: Electron.IpcMainInvokeEvent) => boolean,
): () => void {
  const handlers = providerAccountsHandlers(service);
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, input) => {
      if (event.senderFrame !== event.sender.mainFrame || !trustedSender(event)) {
        throw new Error("Untrusted provider accounts request");
      }
      return handler(input);
    });
  }
  return () => Object.keys(handlers).forEach((channel) => ipcMain.removeHandler(channel));
}
