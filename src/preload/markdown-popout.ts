import { contextBridge, ipcRenderer } from "electron";
import { checkedTransfer, markdownPopoutChannels as channels, type MarkdownPopoutBridge } from "../shared/markdown-popout";

// Never forward a renderer-supplied argument list or an Electron event object.
const bridge: MarkdownPopoutBridge = {
  getState: () => ipcRenderer.invoke(channels.getState),
  ready: ({ restored }) => ipcRenderer.invoke(channels.ready, { restored }),
  returnToSidebar: ({ transfer }) => ipcRenderer.invoke(channels.returnToSidebar, { transfer: checkedTransfer(transfer) }),
  readDocument: () => ipcRenderer.invoke(channels.readDocument),
  saveDocument: ({ content, expectedDiskVersion, forceOverwrite }) =>
    ipcRenderer.invoke(channels.saveDocument, { content, expectedDiskVersion, forceOverwrite }),
  readAsset: ({ src, allowRemote }) => ipcRenderer.invoke(channels.readAsset, { src, allowRemote }),
  watchStart: () => ipcRenderer.invoke(channels.watchStart),
  watchStop: () => ipcRenderer.invoke(channels.watchStop),
  openExternal: url => ipcRenderer.invoke(channels.openExternal, url),
  confirmClose: ({ requestId, close }) => ipcRenderer.invoke(channels.confirmClose, { requestId, close }),
  onEvent: listener => {
    const receive = (_event: Electron.IpcRendererEvent, value: Parameters<typeof listener>[0]) => listener(value);
    ipcRenderer.on(channels.event, receive);
    return () => { ipcRenderer.removeListener(channels.event, receive); };
  },
};

const prefix = "--moshi-markdown-entry=";
const entry = process.argv.find(arg => arg.startsWith(prefix));
const page = globalThis as typeof globalThis & { window?: { top: unknown }; location?: { href: string } };
if (entry && process.isMainFrame && page.window && page.window.top === page.window && page.location &&
    encodeURIComponent(page.location.href) === entry.slice(prefix.length)) {
  contextBridge.exposeInMainWorld("moshiMarkdownPopout", bridge);
}
