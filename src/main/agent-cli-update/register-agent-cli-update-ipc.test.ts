import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import {
  agentCliUpdateChannels as channels,
  agentCliUpdateEventChannels,
  type AgentCliUpdateSnapshot,
} from "../../shared/agent-cli-update";
import { registerAgentCliUpdateIpc } from "./register-agent-cli-update-ipc";

const ipc = vi.hoisted(() => ({
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...input: unknown[]) => unknown>(),
}));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: IpcMainInvokeEvent, ...input: unknown[]) => unknown) => ipc.handlers.set(channel, fn),
    removeHandler: (channel: string) => ipc.handlers.delete(channel),
  },
}));

beforeEach(() => ipc.handlers.clear());

function fixture() {
  const makeWindow = () => ({
    isDestroyed: vi.fn(() => false),
    webContents: { mainFrame: {}, send: vi.fn(), isDestroyed: vi.fn(() => false) },
  });
  const mainWindow = makeWindow();
  const popout = makeWindow();
  let liveWindow: ReturnType<typeof makeWindow> | null = mainWindow;
  const mainEvent = { sender: mainWindow.webContents, senderFrame: mainWindow.webContents.mainFrame };
  const popoutEvent = { sender: popout.webContents, senderFrame: popout.webContents.mainFrame };
  const snapshot: AgentCliUpdateSnapshot = { hosts: [] };
  const service = {
    getState: vi.fn(() => snapshot),
    check: vi.fn(async () => snapshot),
    runUpdate: vi.fn(async () => ({ ok: true, outcome: "applied" as const })),
    runAll: vi.fn(async () => []),
    onChange: vi.fn((_callback: (state: AgentCliUpdateSnapshot) => void) => unsubscribe),
  };
  const unsubscribe = vi.fn();
  const trustedMainWindowSender = vi.fn(() => true);
  const dispose = registerAgentCliUpdateIpc({
    service, trustedMainWindowSender, getMainWindow: () => liveWindow as unknown as BrowserWindow | null,
  });
  const invoke = (channel: string, value?: unknown, event: object = mainEvent, ...extra: unknown[]) =>
    ipc.handlers.get(channel)!(event as IpcMainInvokeEvent, value, ...extra);
  return {
    service, mainEvent, popoutEvent, invoke, mainWindow, popout, trustedMainWindowSender,
    setWindow: (window: typeof liveWindow) => { liveWindow = window; },
    push: service.onChange.mock.calls[0][0], dispose, unsubscribe, snapshot,
  };
}

describe("agent CLI update IPC", () => {
  it("rejects popouts, child frames, missing frames and untrusted main-window origins on all channels", () => {
    const { service, invoke, mainEvent, popoutEvent, trustedMainWindowSender } = fixture();
    for (const channel of Object.values(channels)) {
      expect(() => invoke(channel, undefined, popoutEvent)).toThrow("Untrusted");
      expect(() => invoke(channel, undefined, { ...mainEvent, senderFrame: {} })).toThrow("Untrusted");
      expect(() => invoke(channel, undefined, { ...mainEvent, senderFrame: null })).toThrow("Untrusted");
      trustedMainWindowSender.mockReturnValueOnce(false);
      expect(() => invoke(channel)).toThrow("Untrusted");
    }
    for (const handler of [service.getState, service.check, service.runUpdate, service.runAll]) {
      expect(handler).not.toHaveBeenCalled();
    }
  });

  it("rejects extra fields, invalid types and invalid IDs before reaching the service", () => {
    const { invoke, service, mainEvent } = fixture();
    for (const input of [undefined, null, [], {}, { hostId: " " }, { hostId: "x".repeat(201) },
      { hostId: "host", force: 1 }, { hostId: "host", shortCooldown: "true" }, { hostId: "host", args: ["bad"] }]) {
      expect(() => invoke(channels.check, input)).toThrow("Invalid");
    }
    for (const input of [{ hostId: "host", agentId: "shell" }, { hostId: "host", agentId: "codex", expectedInstallId: 12 },
      { hostId: "", agentId: "codex" }, { hostId: "host", agentId: "codex", command: "bad" }]) {
      expect(() => invoke(channels.run, input)).toThrow("Invalid");
    }
    for (const input of [null, [], { hostId: null }, { hostId: "host", extra: 1 }]) {
      expect(() => invoke(channels.runAll, input)).toThrow("Invalid");
    }
    expect(() => invoke(channels.getState, { hostId: "host" })).toThrow("Invalid");
    expect(() => invoke(channels.getState, undefined, mainEvent, "extra")).toThrow("Invalid");
    for (const handler of [service.getState, service.check, service.runUpdate, service.runAll]) {
      expect(handler).not.toHaveBeenCalled();
    }
  });

  it("passes only validated fields and pushes snapshots exclusively to the current main window", async () => {
    const { invoke, service, push, snapshot, mainWindow, popout, setWindow, dispose, unsubscribe } = fixture();
    expect(invoke(channels.getState)).toBe(snapshot);
    await invoke(channels.check, { hostId: "host", force: true, shortCooldown: false });
    await invoke(channels.run, { hostId: "host", agentId: "codex", expectedInstallId: "id" });
    await invoke(channels.runAll);
    await invoke(channels.runAll, { hostId: "host" });
    expect(service.check).toHaveBeenCalledWith({ hostId: "host", force: true, shortCooldown: false });
    expect(service.runUpdate).toHaveBeenCalledWith({ hostId: "host", agentId: "codex", expectedInstallId: "id" });
    expect(service.runAll.mock.calls).toEqual([[{}], [{ hostId: "host" }]]);
    push(snapshot);
    expect(mainWindow.webContents.send).toHaveBeenCalledWith(agentCliUpdateEventChannels.changed, snapshot);
    expect(popout.webContents.send).not.toHaveBeenCalled();
    setWindow(null);
    push(snapshot);
    expect(mainWindow.webContents.send).toHaveBeenCalledTimes(1);
    dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(ipc.handlers.size).toBe(0);
  });
});
