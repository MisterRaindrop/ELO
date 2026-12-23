import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateService } from "./UpdateService";
import { updaterChangedChannel, updaterChannels, type UpdateState } from "../../shared/updater-contracts";

const { handlers, handle, removeHandler, getAllWindows } = vi.hoisted(() => {
  const handlers = new Map<string, (event: unknown, input?: unknown) => unknown>();
  return {
    handlers,
    handle: vi.fn((channel: string, handler: (event: unknown, input?: unknown) => unknown) => { handlers.set(channel, handler); }),
    removeHandler: vi.fn((channel: string) => { handlers.delete(channel); }),
    getAllWindows: vi.fn<() => Array<{ isDestroyed(): boolean; webContents: { send: ReturnType<typeof vi.fn> } }>>(() => []),
  };
});
vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows },
  ipcMain: { handle, removeHandler },
}));
import { registerUpdaterIpc } from "./register-updater-ipc";

beforeEach(() => { handlers.clear(); vi.clearAllMocks(); });

describe("updater download control IPC", () => {
  it("guards and routes pause/resume/cancel and unregisters every channel", async () => {
    const offChange = vi.fn();
    const service = {
      onChange: vi.fn(() => offChange),
      pauseDownload: vi.fn(async () => ({ phase: "paused" })),
      resumeDownload: vi.fn(async () => ({ phase: "downloading" })),
      cancelDownload: vi.fn(async () => ({ phase: "available" })),
    };
    const trusted = {};
    const off = registerUpdaterIpc(service as unknown as UpdateService, (event) => event === trusted);
    for (const [channel, method, phase] of [
      [updaterChannels.pause, service.pauseDownload, "paused"],
      [updaterChannels.resume, service.resumeDownload, "downloading"],
      [updaterChannels.cancel, service.cancelDownload, "available"],
    ] as const) {
      expect(() => handlers.get(channel)!({})).toThrow("Untrusted IPC sender");
      expect(method).not.toHaveBeenCalled();
      await expect(handlers.get(channel)!(trusted)).resolves.toEqual({ phase });
      expect(method).toHaveBeenCalledTimes(1);
    }
    off();
    expect(offChange).toHaveBeenCalledOnce();
    expect(removeHandler).toHaveBeenCalledTimes(Object.values(updaterChannels).length);
    expect(handlers.size).toBe(0);
  });

  it("validates delay preferences and routes and broadcasts install-on-quit changes", () => {
    const send = vi.fn();
    const destroyedSend = vi.fn();
    getAllWindows.mockReturnValueOnce([
      { isDestroyed: () => false, webContents: { send } },
      { isDestroyed: () => true, webContents: { send: destroyedSend } },
    ]);
    let broadcast!: (state: UpdateState) => void;
    const state: UpdateState = {
      phase: "downloaded", currentVersion: "0.11.1", channel: "latest", autoDownload: true,
      updateDelayDays: 3, installOnQuitPending: true, manualCheck: false, hasPrivateToken: false,
      releasesUrl: "https://example.com/releases",
    };
    const service = {
      onChange: (listener: typeof broadcast) => { broadcast = listener; return vi.fn(); },
      setPreferences: vi.fn(),
      scheduleInstallOnQuit: vi.fn(() => { broadcast(state); return state; }),
      cancelInstallOnQuit: vi.fn(() => ({ ...state, installOnQuitPending: false })),
    };
    const trusted = {};
    const off = registerUpdaterIpc(service as unknown as UpdateService, (event) => event === trusted);
    const setPreferences = handlers.get(updaterChannels.setPreferences)!;
    for (const days of [0, 3, 7]) setPreferences(trusted, { autoDownload: false, updateDelayDays: days });
    for (const days of [1, -1, "3", null]) setPreferences(trusted, { autoDownload: false, updateDelayDays: days });
    expect(service.setPreferences.mock.calls).toEqual([
      [{ autoDownload: false, updateDelayDays: 0 }],
      [{ autoDownload: false, updateDelayDays: 3 }],
      [{ autoDownload: false, updateDelayDays: 7 }],
      ...Array.from({ length: 4 }, () => [{ autoDownload: false }]),
    ]);

    const schedule = handlers.get(updaterChannels.scheduleInstallOnQuit)!;
    const cancel = handlers.get(updaterChannels.cancelInstallOnQuit)!;
    expect(() => schedule({})).toThrow("Untrusted IPC sender");
    expect(() => cancel({})).toThrow("Untrusted IPC sender");
    expect(schedule(trusted)).toEqual(state);
    expect(cancel(trusted)).toMatchObject({ installOnQuitPending: false });
    expect(send).toHaveBeenCalledExactlyOnceWith(updaterChangedChannel, state);
    expect(destroyedSend).not.toHaveBeenCalled();
    off();
  });
});
