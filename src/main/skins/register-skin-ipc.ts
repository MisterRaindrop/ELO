import { writeFile } from "node:fs/promises";
import { BrowserWindow, dialog, ipcMain, nativeImage } from "electron";
import { ipcChannels } from "../../shared/contracts";
import { parseSkinPack } from "../../shared/skins";
import type { SkinStore } from "./SkinStore";

export function registerSkinIpc(store: SkinStore, trustedSender?: (event: Electron.IpcMainInvokeEvent) => boolean): () => void {
  const handlers = {
    [ipcChannels.skinGet]: () => store.read(),
    [ipcChannels.skinApply]: (_event: Electron.IpcMainInvokeEvent, value: unknown) => store.apply(value),
    [ipcChannels.skinRemove]: (_event: Electron.IpcMainInvokeEvent, id: unknown) => store.remove(id),
    [ipcChannels.skinImport]: (_event: Electron.IpcMainInvokeEvent, input: unknown) => {
      const pack = parseSkinPack(input);
      // Animation bytes have already passed bounded container validation in
      // parseSkinPack. Only its JPEG poster goes through nativeImage; native
      // animation decoding/playback belongs to the sandboxed renderer.
      if (pack.source.kind === "image" || pack.source.kind === "animation") {
        const image = nativeImage.createFromDataURL(pack.source.kind === "animation" ? pack.source.posterUrl : pack.source.dataUrl);
        const size = image.getSize();
        if (image.isEmpty() || size.width > 4096 || size.height > 4096) throw new Error("Invalid or oversized theme image");
      }
      return store.import(pack);
    },
    [ipcChannels.skinExport]: async (event: Electron.IpcMainInvokeEvent, input: unknown) => {
      const pack = parseSkinPack(input);
      const parent = BrowserWindow.fromWebContents(event.sender);
      if (!parent) throw new Error("Theme window is unavailable");
      const result = await dialog.showSaveDialog(parent, {
        title: "Export theme / 导出皮肤",
        defaultPath: `${pack.name.replace(/[^\p{L}\p{N} _-]/gu, "_")}.moshi-theme.json`,
        filters: [{ name: "Moshi Theme", extensions: ["json"] }],
      });
      if (result.canceled || !result.filePath) return false;
      await writeFile(result.filePath, `${JSON.stringify(pack, null, 2)}\n`, { mode: 0o600 });
      return true;
    },
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, input) => {
      // Subframes must never access local resources or native save dialogs.
      if (event.senderFrame !== event.sender.mainFrame || (trustedSender && !trustedSender(event))) throw new Error("Untrusted theme request");
      return handler(event, input);
    });
  }
  return () => Object.keys(handlers).forEach((channel) => ipcMain.removeHandler(channel));
}
