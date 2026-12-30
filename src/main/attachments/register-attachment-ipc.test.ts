import { describe, expect, it, vi } from "vitest";
import { attachmentChannels as channels, attachmentInvokeChannels } from "../../shared/attachments";
import { registerAttachmentIpc } from "./register-attachment-ipc";

const electron = vi.hoisted(() => ({
  BrowserWindow: { fromWebContents: vi.fn() }, dialog: { showOpenDialog: vi.fn() },
}));
vi.mock("electron", () => electron);

function fixture() {
  const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, payload: never) => unknown>();
  const service = {
    inspectPaths: vi.fn().mockResolvedValue(["item"]), stage: vi.fn(), cancel: vi.fn(), readPreview: vi.fn(),
    readClipboard: vi.fn(), openLocal: vi.fn(),
  };
  registerAttachmentIpc((name, fn) => handlers.set(name, fn), service);
  const sender = { mainFrame: {}, send: vi.fn(), isDestroyed: vi.fn().mockReturnValue(false) };
  const event = { sender, senderFrame: sender.mainFrame } as unknown as Electron.IpcMainInvokeEvent;
  return {
    handlers, sender, service,
    invoke: (name: string, input?: unknown) => handlers.get(name)!(event, input as never),
  };
}

describe("attachment IPC", () => {
  it.each(["file", "image", "folder"])("binds %s selection to its originating window", async (mode) => {
    const { invoke, sender, service } = fixture();
    const parent = {};
    electron.BrowserWindow.fromWebContents.mockReturnValue(parent);
    electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ["/a", "/b"] });
    expect(await invoke(channels.pick, { mode, defaultPath: "/x" })).toEqual({ canceled: false, items: ["item"] });
    expect(electron.BrowserWindow.fromWebContents).toHaveBeenCalledWith(sender);
    expect(electron.dialog.showOpenDialog).toHaveBeenLastCalledWith(parent, {
      properties: [mode === "folder" ? "openDirectory" : "openFile", "multiSelections"], defaultPath: "/x",
      ...(mode === "image" ? { filters: [{ name: "图片", extensions: expect.arrayContaining(["png", "jpg", "heif", "tiff", "avif"]) }] } : {}),
    });
    expect(service.inspectPaths).toHaveBeenCalledWith(["/a", "/b"]);
    electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: true });
    expect(await invoke(channels.pick, { mode })).toEqual({ canceled: true, items: [] });
    expect(service.inspectPaths).toHaveBeenCalledOnce();
  });

  it("registers all invokes and sends progress only to the original live frame", () => {
    const { invoke, service, sender, handlers } = fixture();
    expect([...handlers.keys()].sort()).toEqual([...attachmentInvokeChannels].sort());
    invoke(channels.stage, { jobId: "a" });
    const notify = service.stage.mock.calls[0][1];
    notify({ progress: 1 });
    expect(sender.send).toHaveBeenCalledWith(channels.progress, { progress: 1 });
    sender.mainFrame = {};
    notify({ progress: 2 });
    sender.isDestroyed.mockReturnValue(true);
    notify({ progress: 3 });
    expect(sender.send).toHaveBeenCalledOnce();
    invoke(channels.inspect, { paths: ["/file"] });
    invoke(channels.cancel, { jobId: "job" });
    invoke(channels.readClipboard);
    invoke(channels.readPreview, { localPath: "/file" });
    invoke(channels.openLocal, { localPath: "/folder" });
    expect(service.inspectPaths).toHaveBeenCalledWith(["/file"]);
    expect(service.cancel).toHaveBeenCalledWith("job");
    expect(service.readClipboard).toHaveBeenCalledOnce();
    expect(service.readPreview).toHaveBeenCalledWith("/file");
    expect(service.openLocal).toHaveBeenCalledWith("/folder");
  });
});
