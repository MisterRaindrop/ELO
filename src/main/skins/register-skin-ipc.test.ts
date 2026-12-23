import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipcChannels } from "../../shared/contracts";
import { builtinSkins, packSkin } from "../../shared/skins";
import type { SkinStore } from "./SkinStore";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, input?: unknown) => unknown>(),
  dialog: vi.fn(), write: vi.fn(), image: vi.fn(),
}));
vi.mock("node:fs/promises", () => ({ writeFile: mocks.write }));
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: (event: unknown, input: unknown) => unknown) => mocks.handlers.set(channel, handler), removeHandler: (channel: string) => mocks.handlers.delete(channel) },
  dialog: { showSaveDialog: mocks.dialog }, BrowserWindow: { fromWebContents: () => ({}) },
  nativeImage: { createFromDataURL: mocks.image },
}));
import { registerSkinIpc } from "./register-skin-ipc";
import { animatedPack } from "../../shared/__fixtures__/animation-fixture";
const pack = () => packSkin(builtinSkins[4], builtinSkins[4].tuning);
const frame = {};
const event = { senderFrame: frame, sender: { mainFrame: frame } };
beforeEach(() => { vi.clearAllMocks(); mocks.handlers.clear(); });
describe("theme IPC boundary", () => {
  it("validates animation containers before persistence and only decodes JPEG posters natively", () => {
    const imported = vi.fn(); registerSkinIpc({ import: imported } as unknown as SkinStore);
    const pack = animatedPack();
    mocks.image.mockReturnValue({ isEmpty: () => false, getSize: () => ({ width: 8, height: 6 }) });
    mocks.handlers.get(ipcChannels.skinImport)!(event, pack);
    expect(mocks.image).toHaveBeenCalledWith("data:image/jpeg;base64,AA==");
    expect(imported).toHaveBeenCalledWith(pack);
    expect(() => mocks.handlers.get(ipcChannels.skinImport)!(event, { ...pack, source: { kind: "animation", dataUrl: "data:image/gif;base64,AA==", posterUrl: "data:image/jpeg;base64,AA==" } })).toThrow();
    expect(imported).toHaveBeenCalledOnce();
  });
  it("denies subframes and removes every handler on shutdown", () => {
    const read = vi.fn(); const dispose = registerSkinIpc({ read } as unknown as SkinStore);
    expect(() => mocks.handlers.get(ipcChannels.skinGet)!({ senderFrame: {}, sender: { mainFrame: frame } })).toThrow("Untrusted");
    expect(read).not.toHaveBeenCalled(); dispose(); expect(mocks.handlers.size).toBe(0);
  });
  it("rejects a top-level frame whose URL fails the main-window trust check", () => {
    const read = vi.fn();
    registerSkinIpc({ read } as unknown as SkinStore, () => false);
    expect(() => mocks.handlers.get(ipcChannels.skinGet)!(event)).toThrow("Untrusted");
    expect(read).not.toHaveBeenCalled();
  });
  it("requires a decodable and bounded raster before importing", () => {
    const imported = vi.fn(); registerSkinIpc({ import: imported } as unknown as SkinStore);
    const input = { ...pack(), source: { kind: "image", dataUrl: "data:image/png;base64,AA==" } };
    mocks.image.mockReturnValue({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) });
    expect(() => mocks.handlers.get(ipcChannels.skinImport)!(event, input)).toThrow("Invalid");
    mocks.image.mockReturnValue({ isEmpty: () => false, getSize: () => ({ width: 5000, height: 20 }) });
    expect(() => mocks.handlers.get(ipcChannels.skinImport)!(event, input)).toThrow("oversized");
    expect(imported).not.toHaveBeenCalled();
    mocks.image.mockReturnValue({ isEmpty: () => false, getSize: () => ({ width: 640, height: 400 }) });
    mocks.handlers.get(ipcChannels.skinImport)!(event, input);
    expect(imported).toHaveBeenCalledWith(input);
  });
  it("only writes to a native-dialog-confirmed export location; cancellation writes nothing", async () => {
    registerSkinIpc({} as SkinStore);
    mocks.dialog.mockResolvedValue({ canceled: true });
    expect(await mocks.handlers.get(ipcChannels.skinExport)!(event, pack())).toBe(false);
    expect(mocks.write).not.toHaveBeenCalled();
    mocks.dialog.mockResolvedValue({ canceled: false, filePath: "/test/chosen-theme.json" });
    expect(await mocks.handlers.get(ipcChannels.skinExport)!(event, pack())).toBe(true);
    expect(mocks.write).toHaveBeenCalledWith("/test/chosen-theme.json", `${JSON.stringify(pack(), null, 2)}\n`, { mode: 0o600 });
    await expect(mocks.handlers.get(ipcChannels.skinExport)!(event, { ...pack(), path: "/unrequested" })).rejects.toThrow();
  });
});
