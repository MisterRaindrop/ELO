import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import {
  botSkillUpdateChannels as channels, botSkillUpdateEventChannels, type BotSkillUpdateSnapshot,
} from "../../shared/bot-skill-updates";
import { registerBotSkillUpdateIpc } from "./register-bot-skill-update-ipc";

const handlers = vi.hoisted(() => new Map<string, (event: unknown, input?: unknown) => unknown>());
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (event: unknown, input?: unknown) => unknown) => handlers.set(channel, listener),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

const snapshot: BotSkillUpdateSnapshot = { autoUpdatedCount: 1, conflicts: [] };
const hash = "a".repeat(64);
const botSkill = { botId: "bot-1", skillName: "status-brief" };

function setup() {
  const mainFrame = { url: "file:///app/index.html" };
  const send = vi.fn();
  const webContents = { mainFrame, send, isDestroyed: vi.fn(() => false) };
  const window = { webContents, isDestroyed: vi.fn(() => false) };
  const trusted = { sender: webContents, senderFrame: mainFrame };
  const trustedMainWindowSender = vi.fn((event: IpcMainInvokeEvent) => event.senderFrame?.url === mainFrame.url);
  let notify: ((value: BotSkillUpdateSnapshot) => void) | undefined;
  const unsubscribe = vi.fn(() => { notify = undefined; });
  const updater = {
    getState: vi.fn(() => snapshot),
    scan: vi.fn(() => snapshot),
    backupAndUpdate: vi.fn(() => snapshot),
    ignoreConflict: vi.fn(() => snapshot),
    onChange: vi.fn((listener: (value: BotSkillUpdateSnapshot) => void) => { notify = listener; return unsubscribe; }),
  };
  const dispose = registerBotSkillUpdateIpc({
    updater, mainWindow: () => window as unknown as BrowserWindow, trustedMainWindowSender,
  });
  return {
    window, webContents, trusted, trustedMainWindowSender, updater, unsubscribe, dispose,
    publish: () => notify?.(snapshot),
    call: (channel: string, input?: unknown, event: unknown = trusted) => handlers.get(channel)!(event, input),
  };
}

afterEach(() => handlers.clear());

describe("Bot skill update IPC", () => {
  it("accepts validated actions from the trusted main frame and rejects malformed payloads", () => {
    const { call, updater } = setup();
    expect(call(channels.getState)).toBe(snapshot);
    expect(call(channels.scan)).toBe(snapshot);
    const backupInput = { ...botSkill, expectedCurrentSha256: hash };
    const ignoreInput = { ...botSkill, bundledSha256: hash };
    expect(call(channels.backupAndUpdate, backupInput)).toBe(snapshot);
    expect(call(channels.ignoreConflict, ignoreInput)).toBe(snapshot);
    expect(updater.backupAndUpdate).toHaveBeenCalledExactlyOnceWith(backupInput);
    expect(updater.ignoreConflict).toHaveBeenCalledExactlyOnceWith(ignoreInput);
    expect(() => call(channels.backupAndUpdate, { ...backupInput, skillName: "../status-brief" })).toThrow(/无效/u);
    expect(() => call(channels.ignoreConflict, { ...ignoreInput, bundledSha256: "not-a-hash" })).toThrow(/无效/u);
    expect(() => call(channels.backupAndUpdate, null)).toThrow(/无效/u);
    expect(updater.backupAndUpdate).toHaveBeenCalledTimes(1);
    expect(updater.ignoreConflict).toHaveBeenCalledTimes(1);
  });

  it("rejects subframes and other windows even when the injected URL check accepts them", () => {
    const { call, trusted, webContents, trustedMainWindowSender, updater } = setup();
    const otherWindow = { ...webContents, mainFrame: { ...webContents.mainFrame } };
    for (const channel of Object.values(channels)) {
      expect(() => call(channel, undefined, { ...trusted, senderFrame: { ...trusted.senderFrame } })).toThrow("Untrusted IPC request");
      expect(() => call(channel, undefined, { ...trusted, senderFrame: null })).toThrow("Untrusted IPC request");
      expect(() => call(channel, undefined, { sender: otherWindow, senderFrame: otherWindow.mainFrame })).toThrow("Untrusted IPC request");
    }
    trustedMainWindowSender.mockReturnValue(false);
    expect(() => call(channels.getState)).toThrow("Untrusted IPC request");
    expect(updater.getState).not.toHaveBeenCalled();
    expect(updater.scan).not.toHaveBeenCalled();
    expect(updater.backupAndUpdate).not.toHaveBeenCalled();
    expect(updater.ignoreConflict).not.toHaveBeenCalled();
  });

  it("pushes changes only to the live main window and unregisters handlers and listener", () => {
    const { publish, window, webContents, dispose, unsubscribe } = setup();
    publish();
    expect(webContents.send).toHaveBeenCalledExactlyOnceWith(botSkillUpdateEventChannels.changed, snapshot);
    webContents.isDestroyed.mockReturnValueOnce(true);
    publish();
    window.isDestroyed.mockReturnValueOnce(true);
    publish();
    expect(webContents.send).toHaveBeenCalledTimes(1);
    dispose();
    publish();
    expect(handlers.size).toBe(0);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(webContents.send).toHaveBeenCalledTimes(1);
  });
});
