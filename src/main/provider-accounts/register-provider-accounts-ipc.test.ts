import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipcMain } from "electron";
import {
  defaultProviderAccountPreferences,
  providerAccountChannels,
  SYSTEM_ACCOUNT_ID,
  type ProviderAccountsSnapshot,
} from "../../shared/provider-accounts";
import {
  providerAccountsHandlers,
  registerProviderAccountsIpc,
  type ProviderAccountsIpcService,
} from "./register-provider-accounts-ipc";

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn(),
    removeHandler: vi.fn(),
  },
}));

function makeSnapshot(): ProviderAccountsSnapshot {
  return {
    providers: {
      claude: { provider: "claude", activeAccountId: SYSTEM_ACCOUNT_ID, systemAuthenticated: false, accounts: [] },
      codex: { provider: "codex", activeAccountId: SYSTEM_ACCOUNT_ID, systemAuthenticated: false, accounts: [] },
      antigravity: { provider: "antigravity", activeAccountId: SYSTEM_ACCOUNT_ID, systemAuthenticated: false, accounts: [] },
      gemini: { provider: "gemini", activeAccountId: SYSTEM_ACCOUNT_ID, systemAuthenticated: false, accounts: [] },
      opencode: { provider: "opencode", activeAccountId: SYSTEM_ACCOUNT_ID, systemAuthenticated: false, accounts: [] },
      devin: { provider: "devin", activeAccountId: SYSTEM_ACCOUNT_ID, systemAuthenticated: false, accounts: [] },
    },
    preferences: { ...defaultProviderAccountPreferences },
    checkedAt: "2026-11-26T09:00:00.000Z",
  };
}

function makeService() {
  const snapshot = makeSnapshot();
  const service: ProviderAccountsIpcService = {
    getSnapshot: vi.fn(async () => snapshot),
    addAccount: vi.fn(async (provider, label) => ({
      snapshot,
      account: {
        id: "work-1234",
        provider,
        label,
        createdAt: "2026-11-26T09:00:00.000Z",
        authenticated: false,
        profileDirName: "work-1234",
      },
      loginCommand: `CLAUDE_CONFIG_DIR=/tmp/work-1234 claude`,
    })),
    activateAccount: vi.fn(async () => snapshot),
    renameAccount: vi.fn(async () => snapshot),
    removeAccount: vi.fn(async () => snapshot),
    updatePreferences: vi.fn(async () => snapshot),
    loginCommand: vi.fn(async () => ({ command: "CLAUDE_CONFIG_DIR=/tmp/work-1234 claude" })),
  };
  return { service, snapshot };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("providerAccountsHandlers", () => {
  it("validates every channel input strictly and forwards valid calls", async () => {
    const { service } = makeService();
    const handlers = providerAccountsHandlers(service);

    await handlers[providerAccountChannels.get]();
    expect(service.getSnapshot).toHaveBeenLastCalledWith();

    await handlers[providerAccountChannels.refresh](undefined);
    expect(service.getSnapshot).toHaveBeenLastCalledWith({ refresh: true, probeSystemCredentials: true });

    await handlers[providerAccountChannels.refresh]({ provider: "codex" });
    expect(service.getSnapshot).toHaveBeenLastCalledWith({ refresh: true, provider: "codex", probeSystemCredentials: true });

    await handlers[providerAccountChannels.refresh]({ provider: "antigravity" });
    expect(service.getSnapshot).toHaveBeenLastCalledWith({ refresh: true, provider: "antigravity", probeSystemCredentials: true });

    await handlers[providerAccountChannels.refresh]({ provider: "gemini" });
    expect(service.getSnapshot).toHaveBeenLastCalledWith({ refresh: true, provider: "gemini", probeSystemCredentials: true });
    await expect(handlers[providerAccountChannels.refresh]({ provider: "unknown-provider" })).rejects.toThrow("无效的 AI 提供商");
    await expect(handlers[providerAccountChannels.refresh](["bad"])).rejects.toThrow("无效的账户刷新请求");

    await handlers[providerAccountChannels.add]({ provider: "claude", label: "  Work  " });
    expect(service.addAccount).toHaveBeenCalledWith("claude", "Work");
    await expect(handlers[providerAccountChannels.add]({ provider: "claude", label: "   " })).rejects.toThrow("请输入账户名称");
    await expect(handlers[providerAccountChannels.add]({ provider: "unknown", label: "Work" })).rejects.toThrow("无效的 AI 提供商");

    await handlers[providerAccountChannels.activate]({ provider: "claude", accountId: SYSTEM_ACCOUNT_ID });
    expect(service.activateAccount).toHaveBeenLastCalledWith("claude", SYSTEM_ACCOUNT_ID);
    await handlers[providerAccountChannels.activate]({ provider: "claude", accountId: "work-1234" });
    expect(service.activateAccount).toHaveBeenLastCalledWith("claude", "work-1234");
    await expect(handlers[providerAccountChannels.activate]({ provider: "claude", accountId: "../etc" })).rejects.toThrow("无效的账户标识");

    await handlers[providerAccountChannels.rename]({ provider: "codex", accountId: "work-1234", label: "New Name" });
    expect(service.renameAccount).toHaveBeenCalledWith("codex", "work-1234", "New Name");
    await expect(handlers[providerAccountChannels.rename]({ provider: "codex", accountId: SYSTEM_ACCOUNT_ID, label: "New" })).rejects.toThrow("无效的账户标识");

    await handlers[providerAccountChannels.remove]({ provider: "opencode", accountId: "work-1234" });
    expect(service.removeAccount).toHaveBeenCalledWith("opencode", "work-1234");
    await expect(handlers[providerAccountChannels.remove]({ provider: "opencode", accountId: SYSTEM_ACCOUNT_ID })).rejects.toThrow("无效的账户标识");

    await handlers[providerAccountChannels.updateSettings]({
      claudeUsagePolling: false,
      claudeTerminalSwitchBehavior: "new-sessions-only",
      ignoredField: "drop-me",
    });
    expect(service.updatePreferences).toHaveBeenCalledWith({
      claudeUsagePolling: false,
      claudeTerminalSwitchBehavior: "new-sessions-only",
    });
    await expect(handlers[providerAccountChannels.updateSettings]({ claudeUsagePolling: "no" })).rejects.toThrow("无效的 Claude 额度轮询设置");
    await expect(handlers[providerAccountChannels.updateSettings]({ claudeTerminalSwitchBehavior: "invalid" })).rejects.toThrow("无效的终端切换策略");
    await expect(handlers[providerAccountChannels.updateSettings]({ claudeTerminalSwitchBehavior: "restart" })).rejects.toThrow("无效的终端切换策略");
    await handlers[providerAccountChannels.updateSettings]({
      cursorUsagePolling: true,
      opencodeUsagePolling: true,
      antigravityUsagePolling: false,
    });
    expect(service.updatePreferences).toHaveBeenLastCalledWith({
      cursorUsagePolling: true,
      opencodeUsagePolling: true,
      antigravityUsagePolling: false,
    });
    await expect(handlers[providerAccountChannels.updateSettings]({ cursorUsagePolling: "yes" })).rejects.toThrow("无效的后台额度轮询设置");
    await expect(handlers[providerAccountChannels.updateSettings]({ opencodeUsagePolling: "true" })).rejects.toThrow("无效的后台额度轮询设置");

    await handlers[providerAccountChannels.loginCommand]({ provider: "claude", accountId: "work-1234" });
    expect(service.loginCommand).toHaveBeenCalledWith("claude", "work-1234");
    await expect(handlers[providerAccountChannels.loginCommand]({ provider: "claude", accountId: SYSTEM_ACCOUNT_ID })).rejects.toThrow("无效的账户标识");
  });
});

describe("registerProviderAccountsIpc", () => {
  it("registers all provider account channels, guards desktop main frame, and disposes cleanly", async () => {
    const { service } = makeService();
    const registered = new Map<string, (event: Electron.IpcMainInvokeEvent, input: unknown) => unknown>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, listener) => {
      registered.set(channel, listener as (event: Electron.IpcMainInvokeEvent, input: unknown) => unknown);
    });

    const trustedSender = vi.fn((_event: Electron.IpcMainInvokeEvent) => true);
    const dispose = registerProviderAccountsIpc(service, trustedSender);

    expect([...registered.keys()].sort()).toEqual(Object.values(providerAccountChannels).sort());

    const mainFrame = {};
    const validEvent = { senderFrame: mainFrame, sender: { mainFrame } } as unknown as Electron.IpcMainInvokeEvent;
    await registered.get(providerAccountChannels.get)!(validEvent, undefined);
    expect(service.getSnapshot).toHaveBeenCalledTimes(1);

    const subframeEvent = { senderFrame: {}, sender: { mainFrame } } as unknown as Electron.IpcMainInvokeEvent;
    expect(() => registered.get(providerAccountChannels.get)!(subframeEvent, undefined)).toThrow("Untrusted provider accounts request");

    trustedSender.mockReturnValueOnce(false);
    expect(() => registered.get(providerAccountChannels.get)!(validEvent, undefined)).toThrow("Untrusted provider accounts request");

    dispose();
    expect(ipcMain.removeHandler).toHaveBeenCalledTimes(Object.values(providerAccountChannels).length);
  });
});
