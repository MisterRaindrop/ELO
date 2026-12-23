import { beforeEach, describe, expect, it, vi } from "vitest";
import { mobileSettingsChannels, type MobileSettingsStatus } from "../../shared/mobile-settings";

const handlers = vi.hoisted(() => new Map<string, (event: unknown, value?: unknown) => unknown>());
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (event: unknown, value?: unknown) => unknown) => handlers.set(channel, listener),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

import { registerMobileSettingsIpc, type MobileSettingsControl } from "./mobile-settings-ipc";

const trusted = { trusted: true };
const call = async (channel: string, event: unknown = trusted, input?: unknown): Promise<unknown> => handlers.get(channel)!(event, input);
const relay = { enabled: false, url: "", serverId: "", hasSecret: false, state: "off" } as const;

beforeEach(() => handlers.clear());

describe("mobile settings IPC", () => {
  it("answers each action with the state after it", async () => {
    let state: MobileSettingsStatus = { available: true, enabled: false, running: false, tailscale: true, authorizationBlocked: false, devices: [], relay };
    const control: MobileSettingsControl = {
      status: vi.fn(async () => state),
      pair: vi.fn(async () => { state = { ...state, enabled: true, running: true, url: "https://mac.tailnet.example:48847" }; }),
      revokeAll: vi.fn(async () => { state = { ...state, devices: [] }; }),
      revokeDevice: vi.fn(async () => undefined),
      saveRelayConfig: vi.fn(async () => undefined),
      testRelayConfig: vi.fn(async () => ({ ok: true as const, latencyMs: 30 })),
      disable: vi.fn(async () => { state = { ...state, enabled: false, running: false }; }),
    };
    const dispose = registerMobileSettingsIpc(() => control, (event) => (event as unknown) === trusted);
    await expect(call(mobileSettingsChannels.status)).resolves.toMatchObject({ enabled: false });
    await expect(call(mobileSettingsChannels.pair)).resolves.toMatchObject({ enabled: true, running: true });
    await expect(call(mobileSettingsChannels.revoke)).resolves.toMatchObject({ devices: [] });
    await expect(call(mobileSettingsChannels.disable)).resolves.toMatchObject({ enabled: false, running: false });
    expect(control.revokeAll).toHaveBeenCalledOnce();
    const input = { enabled: true, url: "wss://relay.example.com/ws", serverSecret: "temporary" };
    for (const channel of Object.values(mobileSettingsChannels)) {
      await expect(call(channel, { trusted: false }, input)).rejects.toThrow("Untrusted IPC request");
    }
    await expect(call(mobileSettingsChannels.testRelay, trusted, input)).resolves.toEqual({ ok: true, latencyMs: 30 });
    await expect(call(mobileSettingsChannels.saveRelay, trusted, input)).resolves.not.toHaveProperty("relay.serverSecret");
    await expect(call(mobileSettingsChannels.revokeDevice, trusted, "device-1")).resolves.toMatchObject({ devices: [] });
    expect(control.testRelayConfig).toHaveBeenCalledExactlyOnceWith(input);
    expect(control.saveRelayConfig).toHaveBeenCalledExactlyOnceWith(input);
    expect(control.revokeDevice).toHaveBeenCalledExactlyOnceWith("device-1");
    dispose();
    expect(handlers.size).toBe(0);
  });

  describe("pairing permissions", () => {
    const pair = vi.fn(async () => undefined);

    beforeEach(() => {
      pair.mockClear();
      const control: MobileSettingsControl = {
        status: async () => ({ available: true, enabled: false, running: false, tailscale: true, authorizationBlocked: false, devices: [], relay }),
        pair,
        revokeAll: vi.fn(), revokeDevice: vi.fn(), disable: vi.fn(), saveRelayConfig: vi.fn(), testRelayConfig: vi.fn(),
      };
      registerMobileSettingsIpc(() => control, (event) => (event as unknown) === trusted);
    });

    it.each([
      { restrictProjects: true },
      { restrictProjects: true, allowedProjectIds: [] },
    ])("rejects a missing selection before starting pairing for %j", async (input) => {
      await expect(call(mobileSettingsChannels.pair, trusted, input)).rejects.toThrow("限制项目访问时至少选择一个项目");
      expect(pair).not.toHaveBeenCalled();
    });

    it.each([
      { restrictProjects: "true" },
      { allowedProjectIds: null },
      { allowedProjectIds: [""] },
      { allowedProjectIds: ["    "] },
      { allowedProjectIds: ["::/srv/app"] },
      { allowedProjectIds: ["ssh-host::relative"] },
      { allowedProjectIds: ["ssh-host::/srv/../app"] },
      { allowedProjectIds: ["ssh-host::/srv/app\n"] },
    ])("rejects invalid project permissions %j", async (input) => {
      await expect(call(mobileSettingsChannels.pair, trusted, input)).rejects.toThrow("手机授权范围无效");
      expect(pair).not.toHaveBeenCalled();
    });

    it.each([
      { restrictProjects: true, accessMode: "read-only", allowedProjectIds: ["ssh-host::/srv/app"] },
      { restrictProjects: false, allowedProjectIds: [] },
      { allowedProjectIds: [] },
      { allowedProjectIds: ["/srv/app", "registered-project"] },
    ])("passes the desktop grant through to pairing for %j", async (input) => {
      await call(mobileSettingsChannels.pair, trusted, input);
      expect(pair).toHaveBeenCalledExactlyOnceWith(input);
    });
  });

  it("refuses other senders and says when there is no phone service", async () => {
    registerMobileSettingsIpc(() => undefined, (event) => (event as unknown) === trusted);
    await expect(call(mobileSettingsChannels.revoke, { trusted: false })).rejects.toThrow("Untrusted IPC request");
    await expect(call(mobileSettingsChannels.status)).resolves.toEqual({ available: false, enabled: false, running: false, tailscale: false, authorizationBlocked: false, devices: [], relay });
    await expect(call(mobileSettingsChannels.pair)).rejects.toThrow("手机连接服务还没有启动");
  });
});
